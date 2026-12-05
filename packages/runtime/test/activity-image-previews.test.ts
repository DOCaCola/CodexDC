import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { Protocol } from "electron";
import { installActivityImagePreviews, patchActivityImagePreviews } from "../src/activity-image-previews";

// Small renderer fixtures with the same call, memo and module shapes as the bundle.
const items = `
function groupImages(eA,items){let ew=[],e$=null;for(const t of items){let n=t;switch(n.type){
case"imageView":if(null!=e$){e$.imageCount+=1,e$.imagePaths.push(n.path);break}e$={type:"image-view",id:n.id,imageCount:1,imagePaths:[n.path]},ew.push(e$);break;
case"functionCallOutput":{let e=null;null!=e&&ew.push(e)}}let c="id"in t?eA.itemTimingsById?.[t.id]:void 0}return ew}`;

const card = `
function card(c){let r=[],t;r[0]!==c.imagePaths?(t=c.imagePaths??[],r[0]=c.imagePaths,r[1]=t):t=r[1];let p=t,h=intl.formatMessage({id:"localConversation.imageView.previewAlt"});
return(0,a.jsx)(gallery.BW,{srcs:p,conversationId:"thread",hostId:"local",alt:h,previewFrameClassName:"frame",useImageDialog:!0})}`;

const gallery = `
function ep(e){let{src:Z,conversationId:Y,imageLocation:X,chatGptConversationId:el,hostId:er,alt:eo,availableImageCount:ec,gallery:ew,onPreviewAvailabilityChange:eb}=e,e5=null,eX=null,f={kind:"worktree",path:Z,hostId:er,conversationId:Y};
let e4=(0,R.a)(f,null==e5?void 0:eX?.dataUpdatedAt),e7=e4.dataUrl??e5,e8=!e4.isLoading&&null==e4.dataUrl&&null==e5,ta=!1,ti=!1,C=()=>{e8&&eb?.(!1)},k=[e8];
let tn=ta||ti||e8;if((0,u.useEffect)(C,k),tn){let e,t,n;return ew?.kind==="viewer"?null:{failed:Z}}return{display:e7}}
const gallery={BW:function(e){let{srcs:n,...t}=e,A={...t,availableImageCount:n.length},g=e.selected??null,C=(index,src,available)=>availability.push([index,src,available]);
let N=function(e,t){let l=n[e],i=ep;return(0,a.jsx)(i,{...A,frame:t,src:l,gallery:{kind:"thumbnail",open:()=>{}},onPreviewAvailabilityChange:t=>C(e,l,t)},e+":"+l)};
let m=n.map((e,t)=>N(t));
let p=null!=g&&(0,a.jsx)(ep,{...A,src:g.src,onPreviewAvailabilityChange:e=>C(g.index,g.src,e),gallery:{kind:"viewer",close:()=>{}}});
return[m,p]}};`;

const query = `
let g=(0,i.vU)(o.u,e=>({queryKey:["git-file",e],queryFn:({signal:t})=>{let n=p.appServices?.gitFiles;if(null==n)throw Error("Git file reads are unavailable");return(0,h.z)(n.readBinary(e),t)}})),x=(0,i.vU)(o.u,({isOpenFilePreview:e,objectId:t,thumbnailVersion:n,...a},{get:i})=>{let l={...a};if(null!=n)return{...(0,r.VP)(l,["sent-image-original",n]),gcTime:0};return(0,r.VP)(l)});
function v(e,t){let f=e?.kind==="git",k=null,{data:F,isLoading:L,isFetching:E,isError:O}=(0,i._U)(x,{...e,thumbnailVersion:t});
let U=f?k?.contentsBase64:F?.contentsBase64,N=F?.mimeType;if(!U)return{dataUrl:null,isLoading:L||E,isError:O};return{dataUrl:"data:image/png;base64,"+U,isLoading:L,isError:O}}`;

type Element = { component: (props: object) => unknown; props: Record<string, unknown>; key?: string };
type Preview = { display?: string; failed?: string } | null;

function patched(source: string): string {
  const result = patchActivityImagePreviews(source);
  assert.deepEqual(result.failed, []);
  return result.source;
}

function loadRenderer(chunks: string[]) {
  const files = new Map<string, { contents: string; mtimeMs: number }>();
  const inspections: object[] = [];
  const availability: unknown[] = [];
  const results = new Map<string, unknown>();
  const pending = new Map<string, Promise<unknown>>();
  const context: Record<string, unknown> = {
    availability,
    intl: { formatMessage: ({ id }: { id: string }) => id },
    a: { jsx: (component: Element["component"], props: Element["props"], key?: string) => ({ component, props, key }) },
    u: { useEffect: (effect: () => void) => effect() },
    o: { u: "scope" },
    h: { z: (promise: Promise<unknown>) => promise },
    p: {
      appServices: {
        gitFiles: null,
        workspaceFiles: {
          inspect: async (request: { path: string }) => {
            inspections.push(request);
            return { isFile: true, mtimeMs: files.get(request.path)!.mtimeMs };
          },
        },
      },
    },
    r: {
      VP: (params: { path: string }, key?: unknown[]) => ({
        queryKey: ["workspace-file-binary", ...(key ?? []), params],
        queryFn: async () => ({ contentsBase64: files.get(params.path)!.contents }),
        staleTime: 5_000,
      }),
    },
    i: {
      vU: (_scope: unknown, build: (params: object, options: object) => object) => (params: object) => build(params, { get: () => ({}) }),
      _U: (family: (params: object) => { queryKey: unknown[]; queryFn: (context: object) => Promise<unknown> }, params: object) => {
        const options = family(params);
        const key = JSON.stringify(options.queryKey);
        if (results.has(key)) return { data: results.get(key), isLoading: false, isFetching: false, isError: false };
        if (!pending.has(key)) {
          pending.set(key, options.queryFn({ signal: new AbortController().signal }).then(data => results.set(key, data)));
        }
        return { data: undefined, isLoading: true, isFetching: true, isError: false };
      },
    },
  };
  const renderer = runInNewContext(`${chunks.join("\n")}\n({groupImages,card,gallery,v,x})`, context);
  context.R = { a: renderer.v };

  // Copy renderer values into this realm so strict deep equality compares plain data.
  const render = (element: Element) => structuredClone(element.component(element.props)) as Preview;
  return {
    ...renderer,
    files,
    inspections: () => structuredClone(inspections),
    availability: () => structuredClone(availability),
    settle: () => Promise.all(pending.values()),
    // Queries with gcTime 0 lose their cached result once no preview uses them.
    unmount() {
      results.clear();
      pending.clear();
    },
    renderGallery(element: Element, selected?: { index: number; src: string }) {
      const [thumbnails, viewer] = element.component({ ...element.props, selected }) as [Element[], Element | false];
      return { thumbnails: Array.from(thumbnails, render), viewer: viewer && render(viewer) };
    },
  };
}

test("image-view previews drop files modified after the tool call viewed them", async () => {
  const renderer = loadRenderer([items, card, gallery, query].map(patched));
  const path = "/workspace/frame.png";
  renderer.files.set(path, { contents: "blue", mtimeMs: 2_000 });
  const [group] = renderer.groupImages({ itemTimingsById: { second: { completedAtMs: 3_000 } } }, [
    { type: "imageView", id: "first", path, completedAtMs: 1_000 },
    { type: "imageView", id: "second", path },
  ]);
  assert.equal(group.imageCount, 2);
  assert.deepEqual([...group.imageViewedAtMs], [1_000, 3_000]);

  const element = renderer.card(group);
  assert.deepEqual(renderer.renderGallery(element).thumbnails, [{ display: null }, { display: null }]);
  await renderer.settle();

  const blue = { display: "data:image/png;base64,blue" };
  assert.deepEqual(renderer.renderGallery(element).thumbnails, [null, blue]);
  assert.deepEqual(renderer.availability(), [[0, path, false]]);
  assert.equal(renderer.renderGallery(element, { index: 0, src: path }).viewer, null);
  assert.deepEqual(renderer.renderGallery(element, { index: 1, src: path }).viewer, blue);
  assert.deepEqual(renderer.inspections(), [
    { hostId: "local", path, bypassCache: true },
    { hostId: "local", path, bypassCache: true },
  ]);

  const viewQuery = renderer.x({ path, hostId: "local", thumbnailVersion: "image-view:1000" });
  assert.equal(viewQuery.gcTime, 0);
  assert.equal(viewQuery.staleTime, 5_000);
});

test("image-view previews never keep showing bytes the file no longer has", async () => {
  const renderer = loadRenderer([items, card, gallery, query].map(patched));
  const path = "/workspace/frame.png";
  renderer.files.set(path, { contents: "blue", mtimeMs: 2_000 });
  const viewed = [{ type: "imageView", id: "first", path, completedAtMs: 3_000 }];
  const shown = async (views: object[]) => {
    const [group] = renderer.groupImages({ itemTimingsById: {} }, views);
    const element = renderer.card(group);
    renderer.renderGallery(element);
    await renderer.settle();
    return renderer.renderGallery(element).thumbnails;
  };
  assert.deepEqual(await shown(viewed), [{ display: "data:image/png;base64,blue" }]);

  renderer.files.set(path, { contents: "red", mtimeMs: 4_000 });
  renderer.unmount();
  assert.deepEqual(await shown(viewed), [null]);

  viewed.push({ type: "imageView", id: "second", path, completedAtMs: 5_000 });
  assert.deepEqual(await shown(viewed), [null, { display: "data:image/png;base64,red" }]);
});

test("previews outside image-view cards keep showing the current file", async () => {
  const renderer = loadRenderer([items, card, gallery, query].map(patched));
  const path = "/workspace/upload.png";
  renderer.files.set(path, { contents: "green", mtimeMs: 9_000 });

  const element = { component: renderer.gallery.BW, props: { srcs: [path], conversationId: "thread" } };
  renderer.renderGallery(element);
  await renderer.settle();
  assert.deepEqual(renderer.renderGallery(element).thumbnails, [{ display: "data:image/png;base64,green" }]);
  assert.deepEqual(renderer.inspections(), []);
  assert.equal(renderer.x({ path, thumbnailVersion: 42 }).gcTime, 0);
  assert.deepEqual(Array.from(renderer.x({ path, thumbnailVersion: 42 }).queryKey.slice(0, 3)), ["workspace-file-binary", "sent-image-original", 42]);
});

test("an unpatched query chunk keeps showing the current file", async () => {
  const changedQuery = query.replace("gcTime:0", "gcTime:1000");
  assert.deepEqual(patchActivityImagePreviews(changedQuery), { source: changedQuery, failed: ["stale-image-view-query"] });

  const renderer = loadRenderer([...[items, card, gallery].map(patched), changedQuery]);
  const path = "/workspace/frame.png";
  renderer.files.set(path, { contents: "blue", mtimeMs: 2_000 });
  const [group] = renderer.groupImages({ itemTimingsById: {} }, [{ type: "imageView", id: "first", path, completedAtMs: 1_000 }]);
  const element = renderer.card(group);
  renderer.renderGallery(element);
  await renderer.settle();
  assert.deepEqual(renderer.renderGallery(element).thumbnails, [{ display: "data:image/png;base64,blue" }]);
});

function installOnFakeProtocol() {
  const registered = new Map<string, Parameters<Protocol["handle"]>[1]>();
  const warnings: string[] = [];
  const protocol: Pick<Protocol, "handle"> = {
    handle: (scheme, handler) => {
      registered.set(scheme, handler);
    },
  };
  installActivityImagePreviews(protocol, message => warnings.push(message));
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
  assert.deepEqual(warnings, ["Activity image preview patch stale-image-view-query no longer matches /assets/async/changed.js"]);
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
