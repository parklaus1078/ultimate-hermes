// Text helpers. The dashboard never parses HTML: all archive content is set through
// textContent / attributes (lib/dom.js). escapeHtml exists for the rare place that builds a
// string for a non-HTML sink that a browser might still interpret (e.g. download names).

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes the five HTML-significant characters. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/**
 * The URL when it is an absolute http(s) URL without credentials, else null. Used before a
 * source_uri becomes a link (javascript:, data:, file: and relative values stay plain text).
 */
export function safeHttpUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return url.href;
}

/** Cuts text to max characters (code points) with an ellipsis. */
export function truncate(value, max) {
  const chars = Array.from(String(value ?? ""));
  if (chars.length <= max) return chars.join("");
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** Download file name: no path separators or control characters, at most 150 characters. */
export function safeFilename(value, fallback = "download") {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_")
    .replace(/^\.+/, "_")
    .trim();
  return truncate(cleaned || fallback, 150);
}

/** "2026-12-11 09:30" in the viewer's time zone, or "-" for a missing / invalid value. */
export function formatDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 1536 -> "1.5 KB". */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** 1234567 -> "1,234,567" (fixed en-US grouping so tests are locale independent). */
export function formatCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("en-US") : "-";
}
