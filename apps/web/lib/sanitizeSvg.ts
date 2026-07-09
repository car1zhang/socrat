/**
 * Client-side sanitizer for model-generated inline SVG. Strips scripting
 * vectors while keeping SMIL/CSS animation: removes <script>-like elements,
 * on* event attributes, and any href/src that isn't a same-document
 * fragment reference. Returns "" for unparseable or non-SVG input.
 */

const BANNED_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
]);

const URL_ATTRS = new Set(["href", "xlink:href", "src"]);

/** True when any url(...) in the value points outside the document. */
function hasExternalUrl(value: string): boolean {
  const re = /url\s*\(\s*['"]?\s*([^'")\s]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) {
    if (!(m[1] ?? "").startsWith("#")) return true;
  }
  return false;
}

export function sanitizeSvg(svg: string): string {
  if (typeof window === "undefined") return "";
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (root.nodeName.toLowerCase() !== "svg") return "";
  if (doc.getElementsByTagName("parsererror").length > 0) return "";

  const walk = (el: Element) => {
    for (const child of Array.from(el.children)) {
      const tag = child.nodeName.toLowerCase();
      if (BANNED_ELEMENTS.has(tag)) {
        child.remove();
        continue;
      }
      // <style> may keep CSS animation, but never external fetches
      if (
        tag === "style" &&
        (hasExternalUrl(child.textContent ?? "") ||
          /@import/i.test(child.textContent ?? ""))
      ) {
        child.remove();
        continue;
      }
      walk(child);
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRS.has(name) && !value.startsWith("#")) {
        // external or javascript: reference — drop it
        el.removeAttribute(attr.name);
      } else if (value.toLowerCase().includes("javascript:")) {
        el.removeAttribute(attr.name);
      } else if (hasExternalUrl(value)) {
        // fill/filter/mask/style/etc. pointing at an external resource
        el.removeAttribute(attr.name);
      }
    }
  };
  walk(root);
  return new XMLSerializer().serializeToString(root);
}
