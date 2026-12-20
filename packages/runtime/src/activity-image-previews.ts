type Captures = Record<string, string>;
type Rewrite = readonly [pattern: RegExp, replace: (groups: Captures, match: string) => string];

const ident = String.raw`[$\w]+`;
const call = String.raw`(?:${ident}\.${ident}|\(0,${ident}\.${ident}\))`;
const jsxProps = String.raw`\(0,${ident}\.jsx\)\(${ident},\{\.\.\.${ident},`;
const versionPrefix = '"codexdc-viewed-image:"';
const inactivePreviewMs = 60_000;

// Desktop assigns each inspection a readId. Its gallery wraps both the
// thumbnail and the viewer with the source at the corresponding index.
// Forward that ID even when there is no surrounding source-item context.
const patches = [
  {
    name: "image-view-gallery",
    matches: (source: string) => source.includes('gallery:{kind:"viewer"') && source.includes("availableImageCount:"),
    rewrites: [[
      new RegExp(
        String.raw`(?<start>let ${ident}=(?<viewed>${ident})\?\.sources\[${ident}\]\?\.readId;[^]{0,500}?return (?<wrap>${ident})\((?<index>${ident}),${jsxProps})` +
        String.raw`(?<middle>[^;]{0,200}?gallery:\{kind:"thumbnail"[^]{0,900}?&&\k<wrap>\((?<selected>${ident}\[${ident}\]),${jsxProps})(?=src:${ident}\.src,[^;]{0,200}?gallery:\{kind:"viewer")`,
      ),
      ({ start, viewed, index, middle, selected }: Captures) =>
        `${start}codexdcReadId:${viewed}?.sources[${index}]?.readId,${middle}codexdcReadId:${viewed}?.sources[${selected}]?.readId,`,
    ], [
      new RegExp(String.raw`\{src:${ident},(?:${ident}:${ident},)*conversationId:${ident},imageLocation:${ident},chatGptConversationId:${ident},hostId:${ident},alt:${ident},availableImageCount:`),
      (_groups: Captures, match: string) => `{codexdcReadId,${match.slice(1)}`,
    ], [
      new RegExp(String.raw`(?<read>${call}\((?<location>${ident}),)(?<version>null==${ident}\?void 0:${ident}\?\.dataUpdatedAt)\)`),
      ({ read, location, version }: Captures) => `${read}codexdcReadId!=null&&${location}!=null?${versionPrefix}+codexdcReadId:${version})`,
    ]],
  },
  {
    name: "image-view-query",
    matches: (source: string) => source.includes('"sent-image-original"'),
    rewrites: [[
      new RegExp(
        String.raw`if\(null!=(?<input>${ident})\.thumbnailVersion\)return\{\.\.\.(?<options>${call})\((?<file>${ident}),\["sent-image-original",\k<input>\.thumbnailVersion\]\),gcTime:0\};`,
      ),
      // A new read of the same path gets a fresh query. Keep successful reads
      // fresh for their lifetime and briefly retain them across remounts.
      ({ input, options, file }: Captures, original: string) =>
        `if(typeof ${input}.thumbnailVersion==="string"&&${input}.thumbnailVersion.startsWith(${versionPrefix}))` +
        `return{...${options}(${file},[${input}.thumbnailVersion]),staleTime:Infinity,gcTime:${inactivePreviewMs}};${original}`,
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
