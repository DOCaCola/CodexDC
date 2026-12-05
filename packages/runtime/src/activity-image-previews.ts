import type { Protocol } from "electron";

type Captures = Record<string, string>;
type Rewrite = readonly [pattern: RegExp, replace: (groups: Captures, match: string) => string];

const RENDERER_SCHEME = "app";
const RENDERER_ASSET_HOST = "-";
const ident = String.raw`[$\w]+`;
const imageViewVersion = '"codexdc-viewed-image"';

// Tag just the gallery opened by a Viewed images card. Both its thumbnail
// and its dialog already read the file through the same workspace query.
const patches = [
  {
    name: "image-view-card",
    matches: (source: string) => source.includes("localConversation.imageView.previewAlt") && source.includes("useImageDialog:"),
    rewrites: [[
      new RegExp(String.raw`\.BW,\{srcs:${ident},(?=[^{}]{0,240}?viewedImages:${ident},useImageDialog:)`),
      (_groups: Captures, match: string) => `${match}codexdcViewedImage:!0,`,
    ]],
  },
  {
    name: "image-view-gallery",
    matches: (source: string) => source.includes('gallery:{kind:"viewer"') && source.includes("availableImageCount:"),
    rewrites: [[
      new RegExp(String.raw`\{src:${ident},conversationId:${ident},imageLocation:${ident},chatGptConversationId:${ident},hostId:${ident},alt:${ident},availableImageCount:`),
      (_groups: Captures, match: string) => `{codexdcViewedImage,${match.slice(1)}`,
    ], [
      new RegExp(String.raw`(?<read>\(0,${ident}\.${ident}\)\((?<location>${ident}),)(?<version>null==${ident}\?void 0:${ident}\?\.dataUpdatedAt)\)`),
      ({ read, location, version }: Captures) => `${read}codexdcViewedImage&&${location}!=null?${imageViewVersion}:${version})`,
    ]],
  },
  {
    name: "image-view-query",
    matches: (source: string) => source.includes('"sent-image-original"'),
    rewrites: [[
      new RegExp(
        String.raw`(?<builder>thumbnailVersion:(?<version>${ident}),\.\.\.${ident}\},\{get:(?<get>${ident})\}\)=>\{[^]{0,450}?)` +
          String.raw`(?<original>if\(null!=\k<version>\)return\{\.\.\.\(0,(?<options>${ident}\.${ident})\)\((?<file>${ident}),\["sent-image-original",\k<version>\]\),gcTime:0\};)`,
      ),
      ({ builder, original, version, get, options, file }: Captures) =>
        `${builder}if(${version}===${imageViewVersion})return{...(0,${options})(${file},[${imageViewVersion}],${get}),gcTime:0,refetchOnMount:"always"};${original}`,
    ]],
  },
] satisfies { name: string; matches: (source: string) => boolean; rewrites: Rewrite[] }[];

// Use the same host RPC subscription and scoped atom as Codex's inline audio
// previews. The atom is shared by host and path. Its disposer releases the
// native watch when the last mounted preview stops observing it.
function patchWorkspaceFiles(source: string): string | null {
  const subscription = source.match(new RegExp(
    String.raw`return ${ident}\.onRpcBroken\([^;]{0,180}?\}\)\}${ident}\.d\(${ident},\{\},\{(?<subscribe>${ident}):${ident},${ident}:function\(${ident},${ident}\)\{let ${ident}=${ident}\?\.distinguishPending`,
  ));
  if (!subscription?.groups || subscription.index === undefined) return null;
  const factory = source.lastIndexOf(":(function(", subscription.index);
  const module = source.slice(0, factory).match(/[$\w]+$/)?.[0];
  if (!module) return null;
  const { subscribe } = subscription.groups;
  return applyRewrites(source, [[
    new RegExp(
      String.raw`function (?<options>${ident})\((?<file>${ident}),(?<key>${ident})\)\{return\{queryKey:(?<queryKey>${ident})\(\k<file>,\k<key>\),queryFn:[^{}]*\{signal:${ident}\}[^;]+?staleTime:5e3\}\}` +
        String.raw`let ${ident}=\(0,(?<atoms>${ident})\.vU\)\((?<scope>${ident}\.u),${ident}=>\k<options>\(${ident}\)\);function ${ident}\(${ident}\)\{return \k<queryKey>\(${ident},"open-file-preview"\)\}(?<loader>${ident})\.d\(`,
    ),
    ({ options, file, key, atoms, scope, loader }, match) => {
      const revision = `const codexdcImageRevision=(0,${atoms}.A4)(${scope},()=>0,({hostId,path},{scope,set})=>{let revision=0;` +
        `return ${loader}(${JSON.stringify(module)}).${subscribe}(scope,hostId,(client,_,notify)=>client.rpc.watchFile(path,()=>notify()),()=>set(++revision),()=>{})});`;
      // Attached and environment files have their own read context and may
      // have no corresponding path on the host. Always keep their native read.
      const watch = `if(${key}?.[0]===${imageViewVersion}&&!${file}.attachedFile&&${file}.environmentId==null)` +
        `${key}=[...${key},get(codexdcImageRevision,{hostId:${file}.hostId,path:${file}.path})];`;
      const signature = `function ${options}(${file},${key}){`;
      return revision + match.replace(signature, `function ${options}(${file},${key},get){${watch}`);
    },
  ]]);
}

/** Applies the patches whose code this renderer chunk contains and names those whose code changed shape. */
export function patchActivityImagePreviews(source: string): { source: string; failed: string[] } {
  const failed: string[] = [];
  let patched = source;
  if (source.includes('"workspace-file-binary"') && source.includes("Binary file reads are not supported by this host")) {
    const workspace = patchWorkspaceFiles(source);
    if (workspace == null) failed.push("image-view-file-watch");
    else patched = workspace;
  }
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
