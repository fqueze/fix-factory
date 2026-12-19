// Makes a part of the page look like its new rendering in place, element by element: attributes and text change,
// elements come and go, and what you did to the page stays: a fold's open state, a scroll position, a box you typed in
// (morphing never sets `open`, never replaces an element it can keep, never touches a field you changed or are in).
//
// Children are matched by key (data-view, id, data-key, data-fold, data-patch), the others by position and tag.
// keep: a live element left as it is, with its contents (a part rendered as it was last shown, page.ts).

export type Keep = (live: Element, fresh: Element) => boolean;

export function morph(live: Element, fresh: Element, keep?: Keep): void {
  if (keep?.(live, fresh)) return;
  // A checkbox for another command (a new version of a test plan) comes as rendered: unchecked.
  if (live instanceof HTMLInputElement && live.type === "checkbox" && live.value !== (fresh as HTMLInputElement).value) live.checked = (fresh as HTMLInputElement).defaultChecked;
  syncAttributes(live, fresh);
  if (live instanceof HTMLTextAreaElement) {
    // Its text is its value until you change it: yours then.
    if (live !== document.activeElement && live.value === live.defaultValue) live.defaultValue = (fresh as HTMLTextAreaElement).defaultValue;
    return;
  }
  if (live instanceof HTMLTemplateElement) {
    morphChildren(live.content, (fresh as HTMLTemplateElement).content, keep);
    return;
  }
  morphChildren(live, fresh, keep);
}

function syncAttributes(live: Element, fresh: Element): void {
  for (const a of Array.from(live.attributes)) {
    if (!fresh.hasAttribute(a.name) && !ownAttribute(live, a.name) && !(a.name === "class" && ownClasses(live).length)) live.removeAttribute(a.name);
  }
  for (const a of Array.from(fresh.attributes)) {
    if (ownAttribute(live, a.name)) continue;
    const value = a.name === "class" ? withOwnClasses(a.value, live) : a.value;
    if (live.getAttribute(a.name) !== value) live.setAttribute(a.name, value);
  }
}

// Classes the page sets (client.js): a section you folded, a long diff you showed whole, a clamped text you expanded,
// a copy button's mark, a list easing its rows open.
const OWN_CLASSES = ["folded", "shown", "open", "copied", "easing"];
function ownClasses(el: Element): string[] {
  return OWN_CLASSES.filter((c) => el.classList.contains(c));
}
function withOwnClasses(value: string, live: Element): string {
  const own = ownClasses(live);
  if (!own.length) return value.split(" ").filter((c) => !OWN_CLASSES.includes(c)).join(" ");
  const kept = value.split(" ").filter((c) => c && !OWN_CLASSES.includes(c));
  return [...kept, ...own].join(" ");
}

// What the page and you set on an element, not its rendering: a fold's open state, a field's value, a button the
// page marked sent (client.js).
function ownAttribute(el: Element, name: string): boolean {
  if (name === "open") return el.tagName === "DETAILS";
  if (name === "value") return el.tagName === "INPUT" && (el as HTMLInputElement).type === "text";
  if (name === "checked") return el.tagName === "INPUT";
  if (name === "disabled" || name === "style" || name === "data-sent") return el.tagName === "BUTTON" && (el as HTMLElement).dataset.sent !== undefined;
  return false;
}

function keyOf(n: Node): string | undefined {
  if (!(n instanceof Element)) return undefined;
  for (const a of ["data-view", "id", "data-key", "data-fold", "data-patch"]) {
    const v = n.getAttribute(a);
    if (v !== null) return `${n.tagName} ${a} ${v}`;
  }
  return undefined;
}

// A container's children made those of fresh.
export function morphChildren(live: ParentNode & Node, fresh: ParentNode & Node, keep?: Keep): void {
  // Children sharing a key (two notes of the same second) are matched in order.
  const keyed = new Map<string, Node[]>();
  for (const c of Array.from(live.childNodes)) {
    const k = keyOf(c);
    if (k !== undefined) keyed.set(k, [...(keyed.get(k) ?? []), c]);
  }
  let at: Node | null = live.firstChild;
  for (const f of Array.from(fresh.childNodes)) {
    const k = keyOf(f);
    let match: Node | undefined;
    if (k !== undefined) match = keyed.get(k)?.shift();
    else {
      // Keyed ones in between go where their key is, or away.
      let p = at;
      while (p && keyOf(p) !== undefined) p = p.nextSibling;
      if (p && p.nodeType === f.nodeType && p.nodeName === f.nodeName) match = p;
    }
    if (!match) {
      live.insertBefore(f, at);
      continue;
    }
    if (match !== at) live.insertBefore(match, at);
    else at = at.nextSibling;
    if (match instanceof Element) morph(match, f as Element, keep);
    else if (match.nodeValue !== f.nodeValue) match.nodeValue = f.nodeValue;
  }
  // What the new rendering doesn't have.
  while (at) {
    const next: Node | null = at.nextSibling;
    live.removeChild(at);
    at = next;
  }
  for (const c of [...keyed.values()].flat()) if (c.parentNode === live) live.removeChild(c);
}
