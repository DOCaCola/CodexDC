import type { Protocol } from "electron";
import { patchActivityImagePreviews } from "./activity-image-previews";

const RENDERER_SCHEME = "app";
const RENDERER_ASSET_HOST = "-";
const PRODUCT_MODE_MESSAGE = "sidebarElectron.productMode.trigger";
const PRODUCT_MODE_LABEL = /(?<label>[$\w]+)=[$\w]+\.formatMessage\(\{id:"sidebarElectron\.productMode\.trigger",defaultMessage:"[^"]+"\},\{mode:[$\w]+\}\)/g;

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

/** Desktop and Web Access serve the same renderer patches from the stock archive. */
export function patchRendererScript(pathname: string, source: string, logWarning: (message: string) => void): string {
  const previews = patchActivityImagePreviews(source);
  for (const name of previews.failed) {
    logWarning(`Activity image preview patch ${name} no longer matches ${pathname}`);
  }
  if (!source.includes(PRODUCT_MODE_MESSAGE)) return previews.source;
  const branded = markProductModeTrigger(previews.source);
  if (branded === null) logWarning(`Product mode trigger patch no longer matches ${pathname}`);
  return branded ?? previews.source;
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
