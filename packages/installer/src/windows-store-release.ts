import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DOMParser, type Document, type Element } from "@xmldom/xmldom";

const releaseMarker = "https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json";
const offlineFeed = new URL("https://persistent.oaistatic.com/codex-app-prod/windows-release.json");
const service = "https://fe3.delivery.mp.microsoft.com/ClientWebService/client.asmx";
const updateNamespace = "http://www.microsoft.com/SoftwareDistribution/Server/ClientWebService";
const category = "fdf7dba1-a7bc-4592-ad8e-04aa3b974675";
// Prerequisite categories from the Windows Update Store sync profile.
const syncCategories = [
  1, 2, 3, 11, 19, 544, 549, 2359974, 2359977, 5169044, 8788830, 23110993, 23110994,
  54341900, 54343656, 59830006, 59830007, 59830008, 60484010, 62450018, 62450019, 62450020,
  66027979, 66053150, 97657898, 98822896, 98959022, 98959023, 98959024, 98959025, 98959026,
  104433538, 104900364, 105489019, 117765322, 129905029, 130040031,
  132387090, 132393049, 133399034, 138537048, 140377312, 143747671, 158941041,
  158941042, 158941043, 158941044, 159123858, 159130928, 164836897, 164847386,
  164848327, 164852241, 164852246, 164852252, 164852253,
];
export const codexStoreFamily = "OpenAI.Codex_2p2nqsd0c76g0";
export type WindowsStoreArch = "x64" | "arm64";
const versionPattern = /^\d+(?:\.\d+){3}$/;

export interface WindowsMsixSource {
  label: string;
  url: URL;
  ipFlag?: "--ipv4" | "--ipv6";
}

export interface WindowsStoreRelease {
  sources: WindowsMsixSource[];
  size: number;
  sha256: string;
}

// Windows curl uses the OS certificate store, including enterprise roots.
export function windowsUpdateRequest(args: string[], options: { input?: string; allowTimeout?: boolean } = {}): Promise<string> {
  const curl = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "curl.exe");
  return new Promise((resolve, reject) => {
    const child = execFile(curl, ["--disable", "--silent", "--fail", "--globoff", ...args], {
      windowsHide: true, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout) => {
      // The command-line error can contain a signed delivery URL.
      if (error && !(options.allowTimeout && error.code === 28)) {
        reject(new Error(`Windows update request failed (curl ${error.code ?? "error"}).`));
      }
      else resolve(stdout);
    });
    child.stdin!.on("error", () => { /* An early curl exit is reported by execFile. */ });
    child.stdin!.end(options.input);
  });
}

export async function windowsStoreBuild(): Promise<string> {
  const body = await windowsUpdateRequest(["--proto", "=https", "--max-time", "8", "--max-filesize", "65536", releaseMarker]);
  const marker = JSON.parse(body) as { schemaVersion: number; packageIdentity: string; storeProductId: string; buildVersion: string };
  if (marker.schemaVersion !== 1 || marker.packageIdentity !== "OpenAI.Codex" ||
      marker.storeProductId !== "9PLM9XGG6VKS" || !versionPattern.test(marker.buildVersion)) {
    throw new Error("OpenAI returned an invalid Windows Store release marker.");
  }
  return marker.buildVersion;
}

const parser = new DOMParser({ onError: (level) => {
  if (level !== "warning") throw new Error("Microsoft returned invalid Windows Update XML.");
} });
const elements = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS("*", name));
const value = (node: Document | Element, name: string) => elements(node, name)[0]?.textContent?.trim() ?? "";
const fragment = (node: Element) => parser.parseFromString(`<root>${value(node, "Xml")}</root>`, "application/xml");
const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

async function soap(method: string, body: string, secured = false): Promise<Document> {
  const endpoint = service + (secured ? "/secured" : "");
  const now = new Date();
  const envelope = `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"
    xmlns:a="http://www.w3.org/2005/08/addressing"
    xmlns:o="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"
    xmlns:u="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
    <s:Header><a:Action s:mustUnderstand="1">${updateNamespace}/${method}</a:Action>
    <a:MessageID>urn:uuid:${randomUUID()}</a:MessageID><a:To s:mustUnderstand="1">${endpoint}</a:To>
    <o:Security s:mustUnderstand="1"><u:Timestamp><u:Created>${now.toISOString()}</u:Created>
    <u:Expires>${new Date(now.getTime() + 300_000).toISOString()}</u:Expires></u:Timestamp>
    <w:WindowsUpdateTicketsToken xmlns:w="http://schemas.microsoft.com/msus/2014/10/WindowsUpdateAuthorization" u:id="ClientMSA">
    <w:TicketType Name="MSA" Version="1.0" Policy="MBI_SSL"><w:User /></w:TicketType>
    </w:WindowsUpdateTicketsToken></o:Security></s:Header>
    <s:Body><${method} xmlns="${updateNamespace}">${body}</${method}></s:Body></s:Envelope>`;
  const response = await windowsUpdateRequest(["--proto", "=https", "--max-time", "15", "--max-filesize", "8388608",
    "--header", "Content-Type: application/soap+xml; charset=utf-8", "--data-binary", "@-", endpoint], { input: envelope });
  const doc = parser.parseFromString(response, "application/xml");
  if (elements(doc, "Fault").length) throw new Error(`Windows Update ${method} returned a fault.`);
  return doc;
}

function cookie(node: Element): string {
  return `<cookie><Expiration>${escapeXml(value(node, "Expiration"))}</Expiration>` +
    `<EncryptedData>${escapeXml(value(node, "EncryptedData"))}</EncryptedData></cookie>`;
}

async function resolveOffer(version: string, arch: WindowsStoreArch, log: (message: string) => void): Promise<WindowsStoreRelease | null> {
  const initial = await soap("GetCookie", "<oldCookie/><lastChange>2015-10-21T17:01:07Z</lastChange>" +
    `<currentTime>${new Date().toISOString()}</currentTime><protocolVersion>1.40</protocolVersion>`);
  const initialCookie = elements(initial, "GetCookieResult")[0];
  if (!initialCookie) throw new Error("Windows Update did not issue a cookie.");
  const sync = await soap("SyncUpdates", cookie(initialCookie) + `<parameters>
    <ExpressQuery>false</ExpressQuery>
    <InstalledNonLeafUpdateIDs>${syncCategories.map(id => `<int>${id}</int>`).join("")}</InstalledNonLeafUpdateIDs>
    <OtherCachedUpdateIDs/><SkipSoftwareSync>false</SkipSoftwareSync><NeedTwoGroupOutOfScopeUpdates>true</NeedTwoGroupOutOfScopeUpdates>
    <FilterAppCategoryIds><CategoryIdentifier><Id>${category}</Id></CategoryIdentifier></FilterAppCategoryIds>
    <TreatAppCategoryIdsAsInstalled>true</TreatAppCategoryIdsAsInstalled><AlsoPerformRegularSync>false</AlsoPerformRegularSync><ComputerSpec/>
    <ExtendedUpdateInfoParameters><XmlUpdateFragmentTypes><XmlUpdateFragmentType>Extended</XmlUpdateFragmentType></XmlUpdateFragmentTypes>
    <Locales><string>en-US</string><string>en</string></Locales></ExtendedUpdateInfoParameters>
    <ClientPreferredLanguages><string>en-US</string><string>en</string></ClientPreferredLanguages>
    <ProductsParameters><SyncCurrentVersionOnly>false</SyncCurrentVersionOnly>
    <DeviceAttributes>App=WU;InstallationType=Client;OSVersion=10.0.26100.0;OSArchitecture=${arch === "x64" ? "AMD64" : "ARM64"};DeviceFamily=Windows.Desktop;</DeviceAttributes>
    <CallerAttributes>Interactive=1;IsSeeker=0;</CallerAttributes><Products/></ProductsParameters></parameters>`);
  const moniker = `OpenAI.Codex_${version}_${arch}__2p2nqsd0c76g0`;
  for (const offer of elements(sync, "UpdateInfo")) {
    const doc = fragment(offer);
    if (elements(doc, "AppxMetadata")[0]?.getAttribute("PackageMoniker") !== moniker) continue;
    const identity = elements(doc, "UpdateIdentity")[0];
    const extended = elements(sync, "Update").find(row => value(row, "ID") === value(offer, "ID"));
    const file = extended && elements(fragment(extended), "File")
      .find(row => row.getAttribute("InstallerSpecificIdentifier") === moniker);
    if (!identity || !file) return null;
    const digest = file.getAttribute("Digest");
    const size = Number(file.getAttribute("Size"));
    const sha256 = Buffer.from(elements(file, "AdditionalDigest")
      .find(row => row.getAttribute("Algorithm") === "SHA256")?.textContent?.trim() ?? "", "base64");
    if (!digest || !Number.isSafeInteger(size) || size <= 0 || sha256.length !== 32) {
      throw new Error("Windows Update did not publish the package size and SHA-256.");
    }
    const release: WindowsStoreRelease = { sources: [], size, sha256: sha256.toString("hex") };
    const response = await soap("GetExtendedUpdateInfo2", cookie(elements(sync, "NewCookie")[0] ?? initialCookie) +
      `<updateIDs><UpdateIdentity><UpdateID>${escapeXml(identity.getAttribute("UpdateID") ?? "")}</UpdateID>` +
      `<RevisionNumber>${escapeXml(identity.getAttribute("RevisionNumber") ?? "")}</RevisionNumber></UpdateIdentity></updateIDs>` +
      "<infoTypes><XmlUpdateFragmentType>FileUrl</XmlUpdateFragmentType></infoTypes>", true).catch(error => {
      log(`Microsoft Store download URL unavailable: ${String(error)}`);
      return null;
    });
    if (!response) return release;
    const location = elements(response, "FileLocation").find(row => value(row, "FileDigest") === digest);
    const link = location && value(location, "Url");
    if (!link) return release;
    const url = new URL(link);
    // Delivery can use HTTP. Installation requires the full SHA-256 from the HTTPS SOAP response.
    if (!["https:", "http:"].includes(url.protocol) || !url.hostname.endsWith(".delivery.mp.microsoft.com") ||
        url.username || url.password) throw new Error("Windows Update returned an unexpected download URL.");
    release.sources.push(
      { label: "Microsoft Store (IPv4)", url, ipFlag: "--ipv4" },
      { label: "Microsoft Store (IPv6)", url, ipFlag: "--ipv6" },
    );
    return release;
  }
  return null;
}

async function resolveOfflineSource(version: string, arch: WindowsStoreArch): Promise<WindowsMsixSource | undefined> {
  const body = await windowsUpdateRequest(["--proto", "=https", "--max-time", "4", "--max-filesize", "65536", offlineFeed.href]);
  const feed = JSON.parse(body) as { packageVersion: string; packages: Array<{ architecture: string; downloadUrl: string }> };
  if (feed.packageVersion !== version) return;
  const match = feed.packages.find(pkg => pkg.architecture === arch);
  if (!match) return;
  const url = new URL(match.downloadUrl);
  if (url.protocol !== "https:" || url.origin !== offlineFeed.origin || url.username || url.password) {
    throw new Error("OpenAI returned an unexpected offline MSIX URL.");
  }
  return { label: "OpenAI offline feed", url };
}

export async function resolveWindowsStoreRelease(version: string, arch: WindowsStoreArch, log: (message: string) => void): Promise<WindowsStoreRelease> {
  const offline = resolveOfflineSource(version, arch).catch(error => {
    log(`OpenAI offline feed unavailable: ${String(error)}`);
  });
  // Different Store service responses can offer different builds during rollout.
  for (let attempt = 0; attempt < 3; attempt++) {
    const offer = await resolveOffer(version, arch, log);
    if (!offer) continue;
    // Both sources must match the size and SHA-256 from Microsoft's HTTPS metadata.
    const offlineSource = await offline;
    if (offlineSource) offer.sources.push(offlineSource);
    if (offer.sources.length) return offer;
  }
  throw new Error(`Could not resolve a download and Microsoft verification metadata for Codex ${version} (${arch}).`);
}
