import type { Protocol } from "electron";

type Captures = Record<string, string>;
type Rewrite = readonly [pattern: RegExp, replace: (groups: Captures, match: string) => string];

const RENDERER_SCHEME = "app";
const RENDERER_ASSET_HOST = "-";
const ident = String.raw`[$\w]+`;
const imageViewVersion = "image-view:";

// An image-view tool call only records the path it viewed. Once that file has
// been modified after the call completed, its current bytes no longer show what
// the agent saw, so the preview is dropped instead of rendering the new image.
// The latest view of a file therefore shows its current state, and earlier
// views of a file that changed since disappear.
//
// Each patch is applied to a chunk only when all of its rewrites match. A
// missing patch makes the others fall back to Codex's own behaviour, which
// shows the current file. Rspack duplicates the query module across chunks, so
// every copy is patched on its own when Codex serves it.
const patches = [
  {
    name: "stale-image-view-items",
    matches: (source: string) => source.includes('type:"image-view",') && source.includes("itemTimingsById"),
    rewrites: [[
      new RegExp(
        String.raw`case"imageView":if\(null!=(?<group>${ident})\)\{\k<group>\.imageCount\+=1,\k<group>\.imagePaths\.push\((?<item>${ident})\.path\);break\}` +
          String.raw`\k<group>=\{type:"image-view",id:\k<item>\.id,imageCount:1,imagePaths:\[\k<item>\.path\]\},(?<list>${ident})\.push\(\k<group>\)` +
          String.raw`(?=[^]{0,200}?\}let ${ident}="id"in ${ident}\?(?<turn>${ident})\.itemTimingsById)`,
      ),
      ({ group, item, list, turn }: Captures) => {
        const viewedAtMs = `${item}.completedAtMs??${turn}.itemTimingsById?.[${item}.id]?.completedAtMs`;
        return `case"imageView":if(null!=${group}){${group}.imageCount+=1,${group}.imagePaths.push(${item}.path),${group}.imageViewedAtMs.push(${viewedAtMs});break}` +
          `${group}={type:"image-view",id:${item}.id,imageCount:1,imagePaths:[${item}.path],imageViewedAtMs:[${viewedAtMs}]},${list}.push(${group})`;
      },
    ]],
  },
  {
    name: "stale-image-view-card",
    matches: (source: string) => source.includes("localConversation.imageView.previewAlt") && source.includes(".imagePaths"),
    rewrites: [[
      new RegExp(String.raw`(?<item>${ident})\.imagePaths\?\?\[\][^]{0,600}?\.BW,\{srcs:${ident},(?=[^{}]{0,200}?useImageDialog:)`),
      ({ item }: Captures, match: string) => `${match}imageViewedAtMs:${item}.imageViewedAtMs,`,
    ]],
  },
  {
    name: "stale-image-view-gallery",
    matches: (source: string) => source.includes('gallery:{kind:"viewer"') && source.includes("availableImageCount:"),
    rewrites: [[
      new RegExp(
        String.raw`let (?<src>${ident})=${ident}\[(?<index>${ident})\],[^;]{0,80};` +
          String.raw`return\(0,${ident}\.jsx\)\(${ident},\{\.\.\.(?<props>${ident}),frame:${ident},src:\k<src>,(?=gallery:\{kind:"thumbnail")`,
      ),
      ({ index, props }: Captures, match: string) => `${match}viewedAtMs:${props}.imageViewedAtMs?.[${index}],`,
    ], [
      new RegExp(String.raw`\(0,${ident}\.jsx\)\(${ident},\{\.\.\.(?<props>${ident}),src:(?<selection>${ident})\.src,(?=[^{}]{0,120}?gallery:\{kind:"viewer")`),
      ({ props, selection }: Captures, match: string) => `${match}viewedAtMs:${props}.imageViewedAtMs?.[${selection}.index],`,
    ], [
      new RegExp(String.raw`\{src:${ident},conversationId:${ident},imageLocation:${ident},chatGptConversationId:${ident},hostId:${ident},alt:${ident},availableImageCount:`),
      (_groups: Captures, match: string) => `{viewedAtMs:imageViewedAtMs,${match.slice(1)}`,
    ], [
      new RegExp(String.raw`(?<read>${ident})=\(0,(?<hook>${ident}\.${ident})\)\((?<location>${ident}),(?<version>null==${ident}\?void 0:${ident}\?\.dataUpdatedAt)\)`),
      ({ read, hook, location, version }: Captures) =>
        `${read}=(0,${hook})(${location},null!=imageViewedAtMs?"${imageViewVersion}"+imageViewedAtMs:${version}),staleImageView=${read}.staleImageView`,
    ], [
      new RegExp(String.raw`(?<start>\(0,${ident}\.useEffect\)\(${ident},${ident}\),${ident}\)\{let ${ident},${ident},${ident};return )(?<gallery>${ident})\?\.kind==="viewer"\?null:`),
      ({ start, gallery }: Captures) => `${start}${gallery}?.kind==="viewer"||staleImageView?null:`,
    ]],
  },
  {
    name: "stale-image-view-query",
    matches: (source: string) => source.includes('"sent-image-original"'),
    rewrites: [[
      new RegExp(
        String.raw`(?<gitQuery>let (?<files>${ident})=(?<services>${ident})\.appServices\?\.gitFiles;if\(null==\k<files>\)throw Error\("Git file reads are unavailable"\);` +
          String.raw`return\(0,(?<abortable>${ident}\.${ident})\)\(\k<files>\.readBinary\(${ident}\),${ident}\)\}\}\)\),)(?<builder>[^]{0,400}?)` +
          String.raw`(?<original>if\(null!=(?<version>${ident})\)return\{\.\.\.\(0,(?<options>${ident}\.${ident})\)\((?<params>${ident}),\["sent-image-original",\k<version>\]\),gcTime:0\};)`,
      ),
      ({ gitQuery, services, abortable, builder, original, version, options, params }: Captures) => {
        // Read before inspecting so a write that lands during the read always
        // shows up as a newer modification time. Like Codex's own query, the
        // result is discarded on unmount, so every mount checks the file again
        // and a preview never keeps showing bytes the file no longer has.
        const imageViewQuery =
          `imageViewQuery=(file,viewedAtMs)=>{let query=(0,${options})(file,["image-view",viewedAtMs]);` +
          `return{...query,gcTime:0,queryFn:async context=>{let contents=await query.queryFn(context),inspect=${services}.appServices.workspaceFiles.inspect;` +
          `if(null==inspect)throw Error("File inspection is unavailable for this host.");` +
          `let{mtimeMs}=await(0,${abortable})(inspect({hostId:file.hostId,path:file.path,bypassCache:!0}),context.signal);` +
          `return mtimeMs>viewedAtMs?{contentsBase64:null,staleImageView:!0}:contents}}},`;
        const imageViewBranch =
          `if("string"==typeof ${version}&&${version}.startsWith("${imageViewVersion}"))` +
          `return imageViewQuery(${params},Number(${version}.slice(${imageViewVersion.length})));`;
        return `${gitQuery}${imageViewQuery}${builder}${imageViewBranch}${original}`;
      },
    ], [
      new RegExp(String.raw`let ${ident}=${ident}\?${ident}\?\.contentsBase64:(?<data>${ident})\?\.contentsBase64,`),
      ({ data }: Captures, match: string) =>
        `if(${data}?.staleImageView)return{dataUrl:null,isLoading:!1,isError:!1,staleImageView:!0};${match}`,
    ]],
  },
] satisfies { name: string; matches: (source: string) => boolean; rewrites: Rewrite[] }[];

/** Applies the patches whose code this renderer chunk contains and names those whose code changed shape. */
export function patchActivityImagePreviews(source: string): { source: string; failed: string[] } {
  const failed: string[] = [];
  let patched = source;
  for (const { name, matches, rewrites } of patches) {
    if (!matches(source)) continue;
    const rewritten = applyRewrites(patched, rewrites);
    if (rewritten == null) failed.push(name);
    else patched = rewritten;
  }
  return { source: patched, failed };
}

function applyRewrites(source: string, rewrites: Rewrite[]): string | null {
  let rewritten = source;
  for (const [pattern, replace] of rewrites) {
    const [hit, duplicate] = rewritten.matchAll(new RegExp(pattern, "g"));
    if (!hit || duplicate) return null;
    rewritten = rewritten.slice(0, hit.index) + replace(hit.groups ?? {}, hit[0]) + rewritten.slice(hit.index + hit[0].length);
  }
  return rewritten;
}

/** Patches one renderer script served at `pathname` and warns about patches whose code changed shape. */
export function patchRendererScript(pathname: string, source: string, logWarning: (message: string) => void): string {
  const { source: patched, failed } = patchActivityImagePreviews(source);
  for (const name of failed) {
    logWarning(`Activity image preview patch ${name} no longer matches ${pathname}`);
  }
  return patched;
}

/**
 * Codex serves its renderer from `app://-/` through one `protocol.handle`
 * call in its main process. Wrapping that handler patches the renderer
 * scripts in memory as they load, leaving Codex's archives untouched. Web
 * access reads the same scripts from disk and patches them the same way.
 */
export function installActivityImagePreviews(
  protocol: Pick<Protocol, "handle">,
  logWarning: (message: string) => void,
): void {
  const stockHandle = protocol.handle.bind(protocol);
  protocol.handle = (scheme, handler) => {
    if (scheme !== RENDERER_SCHEME) return stockHandle(scheme, handler);
    return stockHandle(scheme, async (request) => {
      const response = await handler(request);
      const url = new URL(request.url);
      if (!response.ok || url.host !== RENDERER_ASSET_HOST || !url.pathname.endsWith(".js")) return response;

      const source = patchRendererScript(url.pathname, await response.text(), logWarning);
      const headers = new Headers(response.headers);
      headers.delete("Content-Length");
      return new Response(source, { status: response.status, statusText: response.statusText, headers });
    });
  };
}
