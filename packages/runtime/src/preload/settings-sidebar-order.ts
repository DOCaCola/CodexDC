/** Splits on punctuation too, so "codex-dc" and "Codex DC" are the same words. */
function searchWords(text: string): string[] {
  return text.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Every query word has to appear in the entry's label or be a complete word of
 * its group title. Partial title words don't count, otherwise typing the first
 * letters of any "co..." setting would list the whole Codex-DC group.
 */
export function matchesSettingsSearch(query: string, label: string, groupTitle: string): boolean {
  const words = searchWords(query);
  const labelText = label.toLocaleLowerCase();
  const titleWords = searchWords(groupTitle);
  return words.length > 0 &&
    words.every((word) => labelText.includes(word) || titleWords.includes(word));
}

/** The text in the settings search box that shares a nav with this list. */
export function settingsSearchQuery(sidebar: HTMLElement): string {
  const input = sidebar.closest("nav")?.querySelector<HTMLInputElement>("#settings-search");
  return input?.value.trim() ?? "";
}

export interface SettingsNavGroup {
  title: string;
  element: HTMLElement;
}

/**
 * Keep the injected groups in step with the native list. They follow Personal
 * normally. During a search they are filtered and follow the native results.
 */
export function syncSettingsGroups(
  sidebar: HTMLElement,
  groups: SettingsNavGroup[],
  query: string,
): void {
  let anyMatch = false;
  for (const { title, element } of groups) {
    let groupMatches = false;
    for (const button of Array.from(element.querySelectorAll<HTMLElement>(":scope > button"))) {
      const matches = query === "" ||
        matchesSettingsSearch(query, button.getAttribute("aria-label")!, title);
      button.hidden = !matches;
      groupMatches ||= matches;
    }
    element.hidden = !groupMatches;
    anyMatch ||= groupMatches;
  }

  const elements = groups.map((group) => group.element);
  const native = (Array.from(sidebar.children) as HTMLElement[])
    .filter((child) => !elements.includes(child));

  if (query === "") {
    // Use the native panel identifier rather than the translated category title.
    const personal = native.find((section) =>
      section.querySelector('[data-settings-panel-slug="general-settings"]'),
    );
    // Native groups can still be loading. The observer runs this again when
    // they arrive.
    if (personal) placeAfter(sidebar, personal, elements);
    return;
  }

  // The translated "No results found" message is the only native child made of
  // text alone. It is wrong while one of our entries matches.
  for (const child of native) {
    if (child.childElementCount === 0) child.hidden = anyMatch;
  }
  const last = native.at(-1);
  if (last) placeAfter(sidebar, last, elements);
}

function placeAfter(sidebar: HTMLElement, anchor: Element, elements: HTMLElement[]): void {
  let previous = anchor;
  for (const element of elements) {
    // Avoid writes when ordered: each move triggers our MutationObserver.
    if (previous.nextElementSibling !== element) {
      sidebar.insertBefore(element, previous.nextElementSibling);
    }
    previous = element;
  }
}
