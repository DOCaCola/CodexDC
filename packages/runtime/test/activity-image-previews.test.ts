import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { Protocol } from "electron";
import { patchActivityImagePreviews } from "../src/activity-image-previews";
import { installRendererPatches } from "../src/renderer-scripts";

// Small renderer fixtures with the same call, memo and module shapes as the bundle.
const items = `
function groupImages(eA,items){let ew=[],e$=null;for(const t of items){let n=t;switch(n.type){
case"imageView":if(null!=e$){e$.imageCount+=1,e$.imagePaths.push(n.path);break}e$={type:"image-view",id:n.id,imageCount:1,imagePaths:[n.path]},ew.push(e$);break;
case"functionCallOutput":{let e=null;null!=e&&ew.push(e)}}let c="id"in t?eA.itemTimingsById?.[t.id]:void 0}return ew}`;

const card = `
function card(c){let r=[],t;r[0]!==c.imagePaths?(t=c.imagePaths??[],r[0]=c.imagePaths,r[1]=t):t=r[1];let p=t,h=intl.formatMessage({id:"localConversation.imageView.previewAlt"});
return(0,a.jsx)(gallery.BW,{conversationId:"thread",hostId:"local",alt:h,viewedImages:{sources:p.map(src=>({src}))},useImageDialog:!0})}`;

const gallery = `
function ep(e){let{src:Z,liveSourceKey:eu,conversationId:Y,imageLocation:X,chatGptConversationId:el,hostId:er,alt:eo,availableImageCount:ec,gallery:ew,onPreviewAvailabilityChange:eb}=e,e5=null,eX=null,f={kind:"worktree",path:Z,hostId:er,conversationId:Y};
let e4=R.a(f,null==e5?void 0:eX?.dataUpdatedAt),e7=e4.dataUrl??e5,e8=!e4.isLoading&&null==e4.dataUrl&&null==e5,ta=!1,ti=!1,C=()=>{e8&&eb?.(!1)},k=[e8];
let tn=ta||ti||e8;if((0,u.useEffect)(C,k),tn){let e,t,n;return ew?.kind==="viewer"?null:{failed:Z}}return{display:e7}}
const gallery={BW:function(e){let{srcs:z,liveMessageId:f,viewedImages:v,conversationId:c,imageLocation:l,hostId:h,alt:b,imageSource:s,useImageDialog:d}=e;
let n=v?v.sources.map(item=>item.src):z;
let count=n.length,A={conversationId:c,imageLocation:l,hostId:h,alt:b,imageSource:s,useImageDialog:d,availableImageCount:count},g=e.selected??null,C=(index,src,available)=>availability.push([index,src,available]);
let N=function(e,t){let l=n[e],i=ep;return(0,a.jsx)(i,{...A,liveSourceKey:f?f+":"+e:void 0,frame:t,src:l,gallery:{kind:"thumbnail",open:()=>{}},onPreviewAvailabilityChange:t=>C(e,l,t)},e+":"+l)};
let m=n.map((e,t)=>N(t));
let p=null!=g&&(0,a.jsx)(ep,{...A,src:g.src,onPreviewAvailabilityChange:e=>C(g.index,g.src,e),gallery:{kind:"viewer",close:()=>{}}});
return[m,p]}};`;

const query = `
let x=i.O(o.u,(e,{get:t})=>{let {thumbnailVersion,...l}=e;if(null!=e.thumbnailVersion)return{...r.V(l,["sent-image-original",e.thumbnailVersion]),gcTime:0};return r.V(l)});
function v(e,t){let{data:F,isLoading:L}=(0,i._U)(x,{...e,thumbnailVersion:t});return{dataUrl:F?"data:image/png;base64,"+F.contentsBase64:null,isLoading:L}}`;

const workspace = `
const modules={bridge:(function(e,t,n){function watch(e){return e.watch(connect);function connect(){let p=e.rpc;return p.onRpcBroken(e),p.then(r=>{r.onRpcBroken(e)}),e}}n.d(t,{},{j:watch,t:function(e,t){let n=t?.distinguishPending}})})};
function d(e,t=[]){return["workspace-file-binary",...t,e]}
const time={D:{FIVE_SECONDS:5000}};
function h(e,t){let n=null!=e.environmentId&&null==e.attachedFile;return{queryKey:d(e,t),queryFn:t=>read(e,n?void 0:t.signal),...n&&{retry:()=>true},refetchOnMount:({state:{data:e}})=>!!e&&null==e.contentsBase64&&"always",staleTime:time.D.FIVE_SECONDS}}let f=i.O(o.u,e=>h(e));function m(e){return d(e,"open-file-preview")}n.d(r,{},{V:h});
const readError="Binary file reads are not supported by this host";`;

type Element = { component: (props: object) => unknown; props: Record<string, unknown>; key?: string };
type Preview = { display?: string; failed?: string } | null;

function patched(source: string): string {
  const result = patchActivityImagePreviews(source);
  assert.deepEqual(result.failed, []);
  return result.source;
}

function loadRenderer(chunks: string[]) {
  const files = new Map<string, string>();
  const availability: unknown[] = [];
  const results = new Map<string, unknown>();
  const pending = new Map<string, Promise<unknown>>();
  const watches = new Map<string, () => void>();
  const revisions = new Map<string, { value: number; dispose: () => void }>();
  type Target = { hostId: string; path: string };
  type Atom = { mount: (target: Target, state: { scope: object; set: (value: number) => void }) => () => void };
  const get = (atom: Atom, target: Target) => {
    const key = JSON.stringify(target);
    if (!revisions.has(key)) {
      const entry = { value: 0, dispose: () => {} };
      entry.dispose = atom.mount(target, { scope: {}, set: value => { entry.value = value; } });
      revisions.set(key, entry);
    }
    return revisions.get(key)!.value;
  };
  const rpc = {
    watchFile(path: string, notify: () => void) {
      watches.set(path, notify);
      return () => watches.delete(path);
    },
  };
  const loader = Object.assign((id: string) => {
    assert.equal(id, "bridge");
    return { j: (_scope: object, hostId: string, subscribe: Function, notify: () => void) => subscribe({ rpc }, hostId, notify) };
  }, { d: (out: object, _: object, exports: object) => Object.assign(out, exports) });
  const context: Record<string, unknown> = {
    availability,
    intl: { formatMessage: ({ id }: { id: string }) => id },
    a: { jsx: (component: Element["component"], props: Element["props"], key?: string) => ({ component, props, key }) },
    u: { useEffect: (effect: () => void) => effect() },
    o: { u: "scope" },
    r: {},
    n: loader,
    read: async ({ path }: Target) => ({ contentsBase64: files.get(path) }),
    i: {
      A: (_scope: unknown, _initial: unknown, mount: Atom["mount"]) => ({ mount }),
      O: (_scope: unknown, build: (params: object, options: object) => object) => (params: object) => build(params, { get }),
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
    watches,
    availability: () => structuredClone(availability),
    settle: () => Promise.all(pending.values()),
    // Queries with gcTime 0 lose their cached result once no preview uses them.
    unmount() {
      for (const entry of revisions.values()) entry.dispose();
      revisions.clear();
      results.clear();
      pending.clear();
    },
    renderGallery(element: Element, selected?: { index: number; src: string }) {
      const [thumbnails, viewer] = element.component({ ...element.props, selected }) as [Element[], Element | false];
      return { thumbnails: Array.from(thumbnails, render), viewer: viewer && render(viewer) };
    },
  };
}

test("all viewed-image thumbnails and the open viewer refresh when a file is overwritten", async () => {
  const renderer = loadRenderer([items, card, workspace, gallery + query].map(patched));
  const path = "C:\\workspace\\frame.png";
  const [group] = renderer.groupImages({ itemTimingsById: {} }, [
    { type: "imageView", path, id: "before", completedAtMs: 1 },
    { type: "imageView", path, id: "after" },
  ]);
  assert.equal(group.imageCount, 2);
  const element = renderer.card(group);
  const selected = { index: 0, src: path };
  const assertVisible = async (contents: string) => {
    renderer.renderGallery(element, selected);
    await renderer.settle();
    const expected = { display: "data:image/png;base64," + contents };
    assert.deepEqual(renderer.renderGallery(element, selected), { thumbnails: [expected, expected], viewer: expected });
  };

  renderer.files.set(path, "blue");
  await assertVisible("blue");
  assert.equal(renderer.watches.size, 1);
  renderer.files.set(path, "red");
  renderer.watches.get(path)!();
  await assertVisible("red");
  assert.deepEqual(renderer.availability(), []);
  renderer.unmount();
  assert.equal(renderer.watches.size, 0);
  renderer.files.set(path, "green");
  await assertVisible("green");
});

test("explicit local environments refresh only the overwritten file while previews stay mounted", async () => {
  const renderer = loadRenderer([items, card, workspace, gallery + query].map(patched));
  const context = { hostId: "local", environmentId: "local", conversationId: "thread" };
  const first = "E:/workspace/Ref 30.png";
  const second = "E:/workspace/Ref 31.png";
  const preview = (path: string) => renderer.v({ ...context, path }, "codexdc-viewed-image").dataUrl;
  renderer.files.set(first, "old");
  renderer.files.set(second, "unchanged");
  preview(first);
  preview(second);
  await renderer.settle();
  assert.equal(preview(first), "data:image/png;base64,old");
  assert.equal(renderer.watches.size, 2);

  renderer.files.set(first, "new");
  renderer.watches.get(first)!();
  assert.equal(preview(second), "data:image/png;base64,unchanged");
  preview(first);
  await renderer.settle();
  assert.equal(preview(first), "data:image/png;base64,new");
  renderer.unmount();
  assert.equal(renderer.watches.size, 0);
});

test("the watcher requires a unique RPC export and a shared binary file key", () => {
  for (const source of [
    workspace.replaceAll(".onRpcBroken(", ".subscribe("),
    workspace + workspace.slice(0, workspace.indexOf("function d(")),
    workspace.replace('d(e,"open-file-preview")', 'other(e,"open-file-preview")'),
  ]) {
    assert.deepEqual(patchActivityImagePreviews(source), { source, failed: ["image-view-file-watch"] });
  }
});

test("attachments and hosted reads retain their own file source without a host watch", async () => {
  const renderer = loadRenderer([items, card, gallery, workspace, query].map(patched));
  const path = "/workspace/upload.png";
  renderer.files.set(path, "green");
  const element = { component: renderer.gallery.BW, props: { srcs: [path], liveMessageId: "live", conversationId: "thread" } };
  renderer.renderGallery(element);
  await renderer.settle();
  assert.deepEqual(renderer.renderGallery(element).thumbnails, [{ display: "data:image/png;base64,green" }]);
  assert.deepEqual(Array.from(renderer.x({ path, thumbnailVersion: 42 }).queryKey.slice(0, 3)), ["workspace-file-binary", "sent-image-original", 42]);
  for (const context of [{ environmentId: "remote" }, { attachedFile: { path } }, { environmentId: "local", attachedFile: { path } }]) {
    const options = renderer.x({ path, hostId: "local", ...context, thumbnailVersion: "codexdc-viewed-image" });
    assert.equal(typeof options.retry === "function", context.environmentId === "remote");
    assert.equal((await options.queryFn({})).contentsBase64, "green");
    assert.equal(options.refetchOnMount, "always");
  }
  assert.equal(renderer.watches.size, 0);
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
