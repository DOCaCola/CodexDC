import assert from "node:assert/strict";
import test from "node:test";
import { matchesSettingsSearch, syncSettingsGroups } from "../src/preload/settings-sidebar-order";

// Navigation fixture with DOM move semantics and a count of observer-producing
// writes. Native sections can be removed and rebuilt independently of ours.
class Button {
  hidden = false;
  constructor(readonly label: string) {}
  getAttribute(name: string): string {
    assert.equal(name, "aria-label");
    return this.label;
  }
}

class Section {
  parent: Sidebar | null = null;
  hidden = false;
  childElementCount = 1;
  buttons: Button[] = [];
  constructor(readonly name: string, readonly hasGeneralPanel = false) {}
  querySelector(selector: string): Section | null {
    assert.equal(selector, '[data-settings-panel-slug="general-settings"]');
    return this.hasGeneralPanel ? this : null;
  }
  querySelectorAll(selector: string): Button[] {
    assert.equal(selector, ":scope > button");
    return this.buttons;
  }
  get nextElementSibling(): Section | null {
    return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null;
  }
}

class Sidebar {
  writes = 0;
  children: Section[] = [];
  constructor(children: Section[]) {
    this.replaceNative(children);
  }
  /** Codex swaps its own children and leaves the injected groups attached. */
  replaceNative(native: Section[], injected: Section[] = []): void {
    this.children = [...injected, ...native];
    for (const section of this.children) section.parent = this;
  }
  insertBefore(section: Section, before: Section | null): void {
    const current = this.children.indexOf(section);
    if (current !== -1) this.children.splice(current, 1);
    const index = before ? this.children.indexOf(before) : this.children.length;
    assert.ok(index >= 0);
    this.children.splice(index, 0, section);
    section.parent = this;
    this.writes++;
  }
  get names(): string[] { return this.children.map((section) => section.name); }
}

function group(title: string, ...labels: string[]): Section {
  const section = new Section(title);
  section.buttons = labels.map((label) => new Button(label));
  return section;
}

const codexDc = () => group("Codex-DC", "Config", "Tweaks", "Tweak Store", "Web Access");

function noResults(): Section {
  const message = new Section("No results found");
  message.childElementCount = 0;
  return message;
}

function sync(sidebar: Sidebar, groups: Section[], query = ""): void {
  syncSettingsGroups(
    sidebar as unknown as HTMLElement,
    groups.map((element) => ({ title: element.name, element: element as unknown as HTMLElement })),
    query,
  );
}

const visible = (section: Section): string[] =>
  section.hidden ? [] : section.buttons.filter((button) => !button.hidden).map((button) => button.label);

test("Codex-DC follows Personal on initial settings mount", () => {
  const nav = codexDc();
  const sidebar = new Sidebar([
    new Section("Personal", true), new Section("Integrations"),
    new Section("Coding"), new Section("Archived"), nav,
  ]);
  sync(sidebar, [nav]);
  assert.deepEqual(sidebar.names, ["Personal", "Codex-DC", "Integrations", "Coding", "Archived"]);
});

test("tweak pages follow Codex-DC without repeated observer writes", () => {
  const nav = codexDc();
  const pages = group("Tweaks", "Departments");
  const sidebar = new Sidebar([
    pages, nav, new Section("Personal", true), new Section("Integrations"),
  ]);
  sync(sidebar, [nav, pages]);
  assert.deepEqual(sidebar.names, ["Personal", "Codex-DC", "Tweaks", "Integrations"]);
  const writes = sidebar.writes;
  sync(sidebar, [nav, pages]);
  assert.equal(sidebar.writes, writes);
});

test("search lists only matching entries, after the native results", () => {
  const nav = codexDc();
  const pages = group("Tweaks", "Departments");
  const sidebar = new Sidebar([]);
  sidebar.replaceNative([new Section("Results")], [nav, pages]);
  sync(sidebar, [nav, pages], "store");
  assert.deepEqual(sidebar.names, ["Results", "Codex-DC", "Tweaks"]);
  assert.deepEqual(visible(nav), ["Tweak Store"]);
  assert.equal(pages.hidden, true);
  const writes = sidebar.writes;
  sync(sidebar, [nav, pages], "store");
  assert.equal(sidebar.writes, writes);

  sync(sidebar, [nav, pages], "appearance");
  assert.equal(nav.hidden, true);
  assert.equal(pages.hidden, true);
});

test("the native no-results message shows only when nothing matches", () => {
  const nav = codexDc();
  const message = noResults();
  const sidebar = new Sidebar([nav, message]);
  sync(sidebar, [nav], "web access");
  assert.equal(message.hidden, true);
  assert.deepEqual(visible(nav), ["Web Access"]);
  sync(sidebar, [nav], "web accessories");
  assert.equal(message.hidden, false);
  assert.equal(nav.hidden, true);
});

test("clearing search restores every entry and the usual order", () => {
  const nav = codexDc();
  const pages = group("Tweaks", "Departments");
  const sidebar = new Sidebar([nav, pages, noResults()]);
  sync(sidebar, [nav, pages], "zzz");

  // The cleared query can be seen before the native groups are back.
  sidebar.replaceNative([], [nav, pages]);
  sync(sidebar, [nav, pages]);
  assert.deepEqual(visible(nav), ["Config", "Tweaks", "Tweak Store", "Web Access"]);
  assert.deepEqual(visible(pages), ["Departments"]);

  sidebar.replaceNative([new Section("Personal", true), new Section("Coding")], [nav, pages]);
  sync(sidebar, [nav, pages]);
  assert.deepEqual(sidebar.names, ["Personal", "Codex-DC", "Tweaks", "Coding"]);
});

test("a query matches labels by substring and group titles by whole word", () => {
  const matches = (query: string, label = "Web Access") => matchesSettingsSearch(query, label, "Codex-DC");
  assert.equal(matches("ACC"), true);
  assert.equal(matches("access web"), true);
  assert.equal(matches("web store"), false);
  assert.equal(matches("codex-dc"), true);
  assert.equal(matches("codex web"), true);
  assert.equal(matches("co"), false);
  assert.equal(matches("co", "Config"), true);
  assert.equal(matches("-"), false);
});
