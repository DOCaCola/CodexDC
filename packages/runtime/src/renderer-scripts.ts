import type { Protocol } from "electron";
import { patchActivityImagePreviews } from "./activity-image-previews";

const RENDERER_SCHEME = "app";
const RENDERER_ASSET_HOST = "-";
const PRODUCT_MODE_MESSAGE = "sidebarElectron.productMode.trigger";
const PRODUCT_MODE_LABEL = /(?<label>[$\w]+)=[$\w]+\.formatMessage\(\{id:"sidebarElectron\.productMode\.trigger",defaultMessage:"[^"]+"\},\{mode:[$\w]+\}\)/g;
const SIDEBAR_FOOTER_LAYOUT = /\{alignTrailingWithRows:(?<aligned>[$\w]+),(?:compact:(?<compact>[$\w]+),)?leading:[$\w]+,showProfileDivider:[$\w]+,trailing:(?<trailing>[$\w]+)\}=[$\w]+/g;

/** Give the native product switch a selector independent of its translated label. */
export function markProductModeTrigger(source: string): string | null {
  const [message, duplicate] = source.matchAll(PRODUCT_MODE_LABEL);
  if (!message?.groups || duplicate) return null;
  const { label } = message.groups;
  const start = message.index + message[0].length;
  const button = /"aria-describedby":[$\w]+,"aria-label":(?<label>[$\w]+),color:"secondary",variant:"ghost",pill:!1,size:"lg"/g;
  const [hit, duplicateButton] = Array.from(source.slice(start, start + 1400).matchAll(button))
    .filter(match => match.groups?.label === label);
  if (!hit || duplicateButton) return null;
  return source.slice(0, start + hit.index) + '"data-codexdc-product-mode-trigger":!0,' + source.slice(start + hit.index);
}

/** Mark the horizontal control group that contains Usage in the sidebar footer. */
export function markSidebarFooterControls(source: string): string | null {
  const [layout, duplicate] = source.matchAll(SIDEBAR_FOOTER_LAYOUT);
  if (!layout?.groups || duplicate) return null;
  const { aligned, compact, trailing } = layout.groups;
  const start = layout.index + layout[0].length;
  // Follow the trailing prop within the footer. Its spacing classes change
  // independently of the Usage control, and other components reuse its locals.
  const nearby = source.slice(start, start + 1800).split("}function ", 1)[0];
  const controls = /(?:\.jsx\)\("div",\{)(?=className:[$\w]+,children:(?<child>[$\w]+)\}\))/g;
  const [hit, duplicateControls] = Array.from(nearby.matchAll(controls)).filter(match => match.groups?.child === trailing);
  if (!hit || duplicateControls) return null;
  const offset = start + hit.index + hit[0].length;
  const horizontal = compact ? `${aligned}&&!${compact}` : aligned;
  const marker = `"data-codexdc-sidebar-footer-controls":${horizontal}?!0:void 0,`;
  return source.slice(0, offset) + marker + source.slice(offset);
}

/** Desktop and Web Access serve the same renderer patches from the stock archive. */
export function patchRendererScript(pathname: string, source: string, logWarning: (message: string) => void): string {
  const previews = patchActivityImagePreviews(source);
  for (const name of previews.failed) {
    logWarning(`Activity image preview patch ${name} no longer matches ${pathname}`);
  }
  let patched = previews.source;
  if (source.includes(PRODUCT_MODE_MESSAGE)) {
    const branded = markProductModeTrigger(patched);
    if (branded === null) logWarning(`Product mode trigger patch no longer matches ${pathname}`);
    else patched = branded;
  }
  if (source.includes("alignTrailingWithRows:")) {
    const footer = markSidebarFooterControls(patched);
    if (footer === null) logWarning(`Sidebar footer controls patch no longer matches ${pathname}`);
    else patched = footer;
  }
  return patched;
}

/** Wrap the stock app protocol without altering its renderer archive. */
export function installRendererPatches(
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
