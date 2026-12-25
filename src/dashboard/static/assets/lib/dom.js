// The only way the dashboard builds DOM. Strings always become text nodes (textContent);
// attributes go through setAttribute after a check; event handlers must be functions (never
// strings). There is no HTML parsing anywhere, which together with the Trusted Types CSP
// means archive content can never become markup or script.

const SVG_NS = "http://www.w3.org/2000/svg";
const URL_ATTRIBUTES = new Set(["href", "src", "xlink:href", "action", "formaction", "poster"]);
const FORBIDDEN_ATTRIBUTES = new Set(["style", "srcdoc"]);

/** Same-document, same-origin, blob:, image data: or http(s) URLs only. */
export function isSafeAttributeUrl(value) {
  const text = String(value);
  if (text.startsWith("#") || (text.startsWith("/") && !text.startsWith("//"))) return true;
  if (text.startsWith("blob:")) return true;
  if (/^data:image\/(png|jpeg|gif|webp);/i.test(text)) return true;
  return /^https?:\/\//i.test(text);
}

function applyAttributes(el, attrs) {
  if (!attrs) return;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    const name = key.toLowerCase();
    if (name.startsWith("on")) {
      if (typeof value !== "function") throw new Error(`Event handler ${key} must be a function.`);
      el.addEventListener(name.slice(2), value);
      continue;
    }
    if (FORBIDDEN_ATTRIBUTES.has(name)) throw new Error(`Attribute ${key} is not allowed.`);
    if (URL_ATTRIBUTES.has(name) && !isSafeAttributeUrl(value)) throw new Error(`Unsafe URL in ${key}.`);
    el.setAttribute(key, value === true ? "" : String(value));
  }
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(el, child);
    } else if (child instanceof Node) {
      el.appendChild(child);
    } else {
      el.appendChild(document.createTextNode(String(child)));
    }
  }
}

/** h("a", { href: "#/x", class: "link", onclick: fn }, "text", otherNode, [more]) */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  applyAttributes(el, attrs);
  appendChildren(el, children);
  return el;
}

/** Same as h for SVG elements. */
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  applyAttributes(el, attrs);
  appendChildren(el, children);
  return el;
}

/** Replaces all children of el. */
export function mount(el, ...children) {
  el.replaceChildren();
  appendChildren(el, children);
  return el;
}

/** A visually hidden label / text for screen readers. */
export function srOnly(text) {
  return h("span", { class: "sr-only" }, text);
}
