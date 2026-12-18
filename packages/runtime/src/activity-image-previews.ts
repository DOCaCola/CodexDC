type Captures = Record<string, string>;
type Rewrite = readonly [pattern: RegExp, replace: (groups: Captures, match: string) => string];

const ident = String.raw`[$\w]+`;
const call = String.raw`(?:${ident}\.${ident}|\(0,${ident}\.${ident}\))`;
const propBindings = String.raw`(?:${ident}:${ident},)*`;
const imageViewVersion = '"codexdc-viewed-image"';

// The gallery explicitly picks its shared props. Forward its own viewedImages
// flag to both the thumbnail and the dialog, without tagging other galleries.
const patches = [
  {
    name: "image-view-gallery",
    matches: (source: string) => source.includes('gallery:{kind:"viewer"') && source.includes("availableImageCount:"),
    rewrites: [[
      new RegExp(
        String.raw`\{srcs:${ident},${propBindings}viewedImages:(?<viewed>${ident}),conversationId:(?<conversation>${ident}),[^;]{0,250};` +
          String.raw`[^]{0,1800}?\{conversationId:\k<conversation>,imageLocation:${ident},hostId:${ident},alt:${ident},imageSource:${ident},useImageDialog:${ident},availableImageCount:${ident}(?=\})`,
      ),
      ({ viewed }: Captures, match: string) => `${match},codexdcViewedImage:null!=${viewed}`,
    ], [
      new RegExp(String.raw`\{src:${ident},${propBindings}conversationId:${ident},imageLocation:${ident},chatGptConversationId:${ident},hostId:${ident},alt:${ident},availableImageCount:`),
      (_groups: Captures, match: string) => `{codexdcViewedImage,${match.slice(1)}`,
    ], [
      new RegExp(String.raw`(?<read>${call}\((?<location>${ident}),)(?<version>null==${ident}\?void 0:${ident}\?\.dataUpdatedAt)\)`),
      ({ read, location, version }: Captures) => `${read}codexdcViewedImage&&${location}!=null?${imageViewVersion}:${version})`,
    ]],
  },
  {
    name: "image-view-query",
    matches: (source: string) => source.includes('"sent-image-original"'),
    rewrites: [[
      new RegExp(
        String.raw`(?<builder>\((?<input>${ident}),\{get:(?<get>${ident})\}\)=>\{[^]{0,1100}?)` +
          String.raw`(?<original>if\(null!=\k<input>\.thumbnailVersion\)return\{\.\.\.(?<options>${call})\((?<file>${ident}),\["sent-image-original",\k<input>\.thumbnailVersion\]\),gcTime:0\};)`,
      ),
      ({ builder, original, input, get, options, file }: Captures) =>
        `${builder}if(${input}.thumbnailVersion===${imageViewVersion})return{...${options}(${file},[${imageViewVersion}],${get}),gcTime:0,refetchOnMount:"always"};${original}`,
    ]],
  },
] satisfies { name: string; matches: (source: string) => boolean; rewrites: Rewrite[] }[];

// Use the same host RPC subscription and scoped atom as Codex's inline audio
// previews. The atom is shared by host and path. Its disposer releases the
// native watch when the last mounted preview stops observing it.
function patchWorkspaceFiles(source: string): string | null {
  // Identify the subscription by its export, independently of how the RPC
  // client handles synchronous and asynchronous disposal.
  const [subscription, duplicate] = source.matchAll(new RegExp(
    String.raw`${ident}\.d\(${ident},\{\},\{(?<subscribe>${ident}):${ident},${ident}:function\(${ident},${ident}\)\{let ${ident}=${ident}\?\.distinguishPending`,
    "g",
  ));
  if (!subscription?.groups || duplicate) return null;
  const factory = source.lastIndexOf(":(function(", subscription.index);
  if (factory < 0 || !source.slice(factory, subscription.index).includes(".onRpcBroken(")) return null;
  const module = source.slice(0, factory).match(/[$\w]+$/)?.[0];
  if (!module) return null;
  const { subscribe } = subscription.groups;
  // The binary query and open-file preview share a key builder. Match that
  // relationship and leave the native read, retry and refetch logic intact.
  return applyRewrites(source, [[
    new RegExp(
      String.raw`function (?<options>${ident})\((?<file>${ident}),(?<key>${ident})\)\{` +
        String.raw`(?=[^{}]{0,250}return\{queryKey:(?<queryKey>${ident})\(\k<file>,\k<key>\),[^]{0,1500}?\}\}` +
        String.raw`let ${ident}=(?<atoms>${ident})\.O\((?<scope>${ident}\.u),${ident}=>\k<options>\(${ident}\)\);function ${ident}\(${ident}\)\{return \k<queryKey>\(${ident},"open-file-preview"\)\}(?<loader>${ident})\.d\()`,
    ),
    ({ options, file, key, atoms, scope, loader }) => {
      const revision = `const codexdcImageRevision=${atoms}.A(${scope},()=>0,({hostId,path},{scope,set})=>{let revision=0;` +
        `return ${loader}(${JSON.stringify(module)}).${subscribe}(scope,hostId,(client,_,notify)=>client.rpc.watchFile(path,()=>notify()),()=>set(++revision),()=>{})});`;
      // Desktop identifies host files by either an absent environment or
      // "local". Attachments and other environments own their own paths.
      const watch = `if(${key}?.[0]===${imageViewVersion}&&!${file}.attachedFile&&` +
        `(${file}.environmentId==null||${file}.environmentId==="local"))` +
        `${key}=[...${key},get(codexdcImageRevision,{hostId:${file}.hostId,path:${file}.path})];`;
      return revision + `function ${options}(${file},${key},get){${watch}`;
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
