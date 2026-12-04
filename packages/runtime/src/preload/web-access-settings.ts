import { ipcRenderer } from "electron";
import { errorText } from "./backend-settings";
import {
  settingsDescriptionClass,
  settingsInputClass,
  settingsRow,
  settingsSwitch,
  stockButton,
} from "./stock-settings-controls";

interface WebAccessState {
  enabled: boolean;
  port: number;
  allowNetwork: boolean;
  passwordSet: boolean;
  running: boolean;
  error: string | null;
  urls: string[];
  browsers: number;
}

function webAccess(action: string, value?: unknown): Promise<WebAccessState> {
  return ipcRenderer.invoke("codexdc:web-access", action, value);
}

const reveal = (element: HTMLElement, shown: boolean) => { element.style.display = shown ? "" : "none"; };

function describe(state: WebAccessState): string {
  if (!state.passwordSet) return "Set a password to turn on web access.";
  if (state.error) return `Could not start: ${state.error}`;
  if (!state.running) return "Use Codex-DC from a web browser.";
  if (state.browsers === 0) return "Running. No browsers connected.";
  return `Running. ${state.browsers} ${state.browsers === 1 ? "browser" : "browsers"} connected.`;
}

/** Web access settings. Every control saves immediately. */
export function renderWebAccessSettings(root: HTMLElement): void {
  root.className = "flex flex-col divide-y divide-border text-sm text-default";
  let state: WebAccessState | null = null;

  const access = settingsRow("Web access");
  const accessInfo = document.createElement("div");
  accessInfo.className = settingsDescriptionClass;
  accessInfo.textContent = "Loading…";
  access.stack.appendChild(accessInfo);
  const enabled = settingsSwitch(false, (checked) => run(checked ? "Starting…" : "Stopping…", async () => {
    await webAccess("set-enabled", checked);
  }), "Web access");
  access.actions.appendChild(enabled);

  const password = settingsRow("Password");
  const passwordInfo = document.createElement("div");
  passwordInfo.className = settingsDescriptionClass;
  password.stack.appendChild(passwordInfo);
  const passwordInput = document.createElement("input");
  passwordInput.type = "password";
  passwordInput.autocomplete = "new-password";
  passwordInput.placeholder = "New password";
  passwordInput.className = settingsInputClass;
  passwordInput.setAttribute("aria-label", "New password");
  const savePassword = () => run("Saving the password…", async () => {
    await webAccess("set-password", passwordInput.value);
    passwordInput.value = "";
    return "Password saved. Browsers need to sign in again.";
  });
  passwordInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void savePassword();
  });
  password.actions.append(passwordInput, stockButton("Save", () => void savePassword()));

  const network = settingsRow(
    "Allow other devices",
    "Also listen on your local network. Web access uses unencrypted HTTP, so only allow this on a network you trust or over a VPN.",
  );
  const allowNetwork = settingsSwitch(false, (checked) => run("Saving…", async () => {
    await webAccess("set-allow-network", checked);
  }), "Allow other devices");
  network.actions.appendChild(allowNetwork);

  const port = settingsRow("Port");
  const portInput = document.createElement("input");
  portInput.type = "number";
  portInput.min = "1024";
  portInput.max = "65535";
  portInput.className = settingsInputClass;
  portInput.setAttribute("aria-label", "Port");
  portInput.addEventListener("change", () => void run("Saving…", async () => {
    await webAccess("set-port", Number(portInput.value));
  }));
  port.actions.appendChild(portInput);

  const address = settingsRow("Address");
  const addressList = document.createElement("div");
  addressList.className = `${settingsDescriptionClass} select-text`;
  address.stack.appendChild(addressList);
  address.actions.appendChild(stockButton("Open in browser", () => void run("", async () => {
    await webAccess("open");
  })));

  const message = document.createElement("p");
  message.className = `${settingsDescriptionClass} px-4 py-3`;
  message.setAttribute("role", "status");
  const show = (text: string) => { message.textContent = text; reveal(message, !!text); };

  const render = () => {
    if (!state) return;
    accessInfo.textContent = describe(state);
    enabled.setChecked(state.enabled);
    passwordInfo.textContent = state.passwordSet
      ? "A password is set. Saving a new one signs out every browser."
      : "Use at least 8 characters.";
    allowNetwork.setChecked(state.allowNetwork);
    portInput.value = String(state.port);
    reveal(address.row, state.running);
    addressList.replaceChildren(...state.urls.map((url) => {
      const line = document.createElement("div");
      line.textContent = url;
      return line;
    }));
  };

  const setBusy = (busy: boolean) => {
    for (const control of Array.from(root.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button"))) {
      control.disabled = busy;
    }
  };

  async function run(working: string, action?: () => Promise<string | void>): Promise<void> {
    setBusy(true);
    show(working);
    try { show((action ? await action() : undefined) ?? ""); }
    catch (error) { show(errorText(error)); }
    try { state = await webAccess("status"); render(); }
    catch (error) { show(errorText(error)); }
    setBusy(false);
  }

  reveal(address.row, false);
  root.append(access.row, password.row, network.row, port.row, address.row, message);
  void run("");
}
