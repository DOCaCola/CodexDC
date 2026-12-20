import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { Protocol } from "electron";
import { patchActivityImagePreviews } from "../src/activity-image-previews";
import { installRendererPatches } from "../src/renderer-scripts";

// Desktop keeps the inspection ID on each source, including repeated paths.
// The viewer indexes the filtered list of available images.
const gallery = `
function ep(e){
 let {src:Z,liveSourceKey:eu,conversationId:Y,imageLocation:X,chatGptConversationId:el,hostId:er,alt:eo,availableImageCount:ec}=e;
 let f={kind:"worktree",path:Z,hostId:er,conversationId:Y,environmentId:"local"},e5=null,eX=null;
 return R.a(f,null==e5?void 0:eX?.dataUpdatedAt)
}
function gallery(e){
 let {srcs:p,liveMessageId:f,viewedImages:h,conversationId:g,hostId:v}=e;
 let C=h?h.sources:p.map(src=>({src})),L={conversationId:g,hostId:v,availableImageCount:C.length};
 let D=function(e,t){let n=h?.sources[e]?.readId;return t};
 let W=function(e,t,n){let i=ep;return D(t,(0,a.jsx)(i,{...L,liveSourceKey:f,frame:n,src:e,gallery:{kind:"thumbnail",open:()=>{}}}))};
 let thumbs=C.map((item,index)=>W(item.src,index)),S=e.available,N=e.selected,j=S&&C[S[N]];
 let viewer=null!=j&&D(S[N],(0,a.jsx)(ep,{...L,src:j.src,onPreviewAvailabilityChange:()=>{},gallery:{kind:"viewer",close:()=>{}}}));
 return {thumbs,viewer}
}`;

const query = `
let x=i.O(o.u,(e,{get:t})=>{let {thumbnailVersion,...l}=e;if(null!=e.thumbnailVersion)return{...r.V(l,["sent-image-original",e.thumbnailVersion]),gcTime:0};return r.V(l)});
function v(e,t){return x({...e,thumbnailVersion:t})}`;

function patched(source: string): string {
  const result = patchActivityImagePreviews(source);
  assert.deepEqual(result.failed, []);
  return result.source;
}

type FileRequest = { path: string; environmentId?: string; attachedFile?: { path: string } };
type Options = {
  queryKey: unknown[];
  queryFn: () => string;
  gcTime?: number;
  staleTime: number;
};

function loadRenderer() {
  const files = new Map<string, string>();
  const reads: string[] = [];
  const R: Record<string, unknown> = {};
  const renderer = runInNewContext(patched(gallery + query) + ";({gallery,v})", {
    R,
    a: { jsx: (component: (props: object) => Options, props: object) => component(props) },
    o: { u: "scope" },
    i: { O: (_: unknown, build: Function) => (params: object) => build(params, {}) },
    r: {
      V: (request: FileRequest, key: unknown[] = []) => ({
        queryKey: ["workspace-file-binary", ...key, request],
        staleTime: 5000,
        queryFn: () => {
          reads.push(request.path);
          return files.get(request.path);
        },
      }),
    },
  });
  R.a = renderer.v;

  const cache = new Map<string, string>();
  function read(options: Options) {
    const key = JSON.stringify(options.queryKey);
    if (!cache.has(key)) cache.set(key, options.queryFn());
    return cache.get(key);
  }

  return {
    files, reads, read, ...renderer,
    inspect(sources: { src: string; readId: string }[], available?: number[]) {
      return renderer.gallery({
        conversationId: "thread", hostId: "local", viewedImages: { sources }, available, selected: 0,
      }) as { thumbs: Options[]; viewer: Options | false };
    },
  };
}

test("each inspection reads the current file once and its viewer shares that preview", () => {
  const renderer = loadRenderer();
  const src = "E:/workspace/frame.png";
  const first = { src, readId: "before" };
  const second = { src, readId: "after" };
  renderer.files.set(src, "blue");
  const original = renderer.inspect([first]).thumbs[0];
  assert.equal(renderer.read(original), "blue");

  renderer.files.set(src, "red");
  const { thumbs, viewer } = renderer.inspect([first, second], [1]);
  assert.ok(viewer);
  assert.equal(renderer.read(thumbs[0]), "blue");
  assert.equal(renderer.read(thumbs[1]), "red");
  assert.equal(renderer.read(viewer), "red");
  assert.deepEqual(renderer.reads, [src, src]);
  assert.equal(original.staleTime, Infinity);
  assert.equal(original.gcTime, 60_000);
  assert.equal(original.refetchOnMount, undefined);
});

test("rebuilding 200 thumbnails and appending a new read leaves old queries untouched", () => {
  const renderer = loadRenderer();
  const sources = Array.from({ length: 200 }, (_, index) => ({
    src: "C:/images/" + index + ".png", readId: String(index),
  }));
  for (const { src } of sources) renderer.files.set(src, "original");
  renderer.inspect(sources).thumbs.forEach(renderer.read);
  assert.equal(renderer.reads.length, 200);

  const src = sources[0].src;
  renderer.files.set(src, "updated");
  const next = renderer.inspect([...sources, { src, readId: "new" }]);
  const previews = next.thumbs.map(renderer.read);
  assert.equal(previews[0], "original");
  assert.equal(previews[200], "updated");
  assert.equal(renderer.reads.length, 201);
});

test("uploads, native thumbnail versions and file read contexts are preserved", () => {
  const renderer = loadRenderer();
  const path = "/workspace/upload.png";
  const { thumbs } = renderer.gallery({ srcs: [path], liveMessageId: "live", conversationId: "thread" });
  assert.equal(thumbs[0].queryKey.length, 2);
  assert.equal(thumbs[0].staleTime, 5000);
  for (const version of [42, "original"]) {
    const options = renderer.v({ path }, version);
    assert.deepEqual(options.queryKey.slice(0, 3), ["workspace-file-binary", "sent-image-original", version]);
    assert.equal(options.gcTime, 0);
  }
  for (const context of [{ environmentId: "remote" }, { attachedFile: { path } }]) {
    const options = renderer.v({ path, ...context }, "codexdc-viewed-image:call");
    assert.deepEqual(structuredClone(options.queryKey.at(-1)), { path, ...context });
  }
});

test("an unrecognized viewer leaves the gallery intact and reports the mismatch", () => {
  const source = gallery.replace("D(S[N],", "D(selected,");
  assert.deepEqual(patchActivityImagePreviews(source), { source, failed: ["image-view-gallery"] });
});

function installOnFakeProtocol() {
  const registered = new Map<string, Parameters<Protocol["handle"]>[1]>();
  const warnings: string[] = [];
  const protocol: Pick<Protocol, "handle"> = {
    handle: (scheme, handler) => {
      registered.set(scheme, handler);
    },
  };
  installRendererPatches(protocol, message => warnings.push(message));
  return { protocol, registered, warnings };
}

function script(source: string): Response {
  return new Response(source, {
    headers: { "Content-Type": "text/javascript", "Content-Length": String(Buffer.byteLength(source)) },
  });
}

test("the app protocol serves patched renderer scripts", async () => {
  const { protocol, registered, warnings } = installOnFakeProtocol();
  const responses = new Map<string, Response>([
    ["app://-/assets/async/query.js", script(query)],
    ["app://-/assets/async/changed.js", script(query.replace("gcTime:0", "gcTime:1000"))],
  ]);
  protocol.handle("app", request => responses.get(request.url)!);
  const handler = registered.get("app")!;

  const response = await handler(new Request("app://-/assets/async/query.js"));
  assert.equal(await response.text(), patched(query));
  assert.equal(response.headers.get("Content-Type"), "text/javascript");
  assert.equal(response.headers.get("Content-Length"), null);
  assert.deepEqual(warnings, []);

  await handler(new Request("app://-/assets/async/changed.js"));
  assert.deepEqual(warnings, ["Activity image preview patch image-view-query no longer matches /assets/async/changed.js"]);
});

test("the app protocol passes other responses through", async () => {
  const { protocol, registered } = installOnFakeProtocol();
  const responses = new Map<string, Response>([
    ["app://-/assets/index.css", new Response("body{}")],
    ["app://fs/C:/workspace/query.js", script(query)],
    ["app://-/assets/missing.js", new Response(null, { status: 404 })],
  ]);
  protocol.handle("app", request => responses.get(request.url)!);
  for (const [url, response] of responses) {
    assert.equal(await registered.get("app")!(new Request(url)), response);
  }

  const fileHandler = () => new Response(query);
  protocol.handle("file", fileHandler);
  assert.equal(registered.get("file"), fileHandler);
});
