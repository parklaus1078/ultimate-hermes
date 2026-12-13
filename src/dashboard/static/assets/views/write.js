// Shared helpers of the dashboard write actions: whether writes are enabled (from health), a
// DOM-built confirm dialog, and a runner that shows progress, conflicts and errors. Write
// controls are only rendered when the server reports remote writes as enabled.
// Write access (the step-up token) is a full-page redirect, so it is obtained BEFORE a form is
// filled in (writeGate), kept alive while the form is edited (keepWriteAlive), and a save that
// would still need a redirect asks first and warns that unsaved text is lost (requireWriteAccess).

import { apiGet } from "../api.js";
import { getWriteToken, hasWriteToken, touchWriteToken } from "../auth.js";
import { h, mount } from "../lib/dom.js";

let cached = null;
let cachedAt = 0;
const CACHE_MS = 60_000;

/** { writesEnabled, limits: { uploadMaxBytes, uploadAllowedMime } } from /api/v1/admin/health (cached 60 s). */
export async function loadWriteState({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
  const health = await apiGet("/api/v1/admin/health");
  cached = { writesEnabled: Boolean(health.writesEnabled), limits: health.limits ?? { uploadMaxBytes: 0, uploadAllowedMime: [] } };
  cachedAt = Date.now();
  return cached;
}

/**
 * Modal confirm dialog built with the DOM (no HTML strings). Resolves to { confirmed, reason }.
 * With withReason a labelled optional reason field (max 500 characters) is shown.
 */
export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false, withReason = false }) {
  return new Promise((resolve) => {
    const reason = withReason ? h("input", { type: "text", id: "confirm-reason", maxlength: "500", autocomplete: "off" }) : null;
    const dialog = h(
      "dialog",
      { class: "dialog", "aria-labelledby": "confirm-title" },
      h(
        "div",
        { class: "dialog-body" },
        h("h2", { id: "confirm-title" }, title),
        h("p", null, message),
        reason ? h("div", { class: "field" }, h("label", { for: "confirm-reason" }, "Reason (optional, stored in the audit log)"), reason) : null,
        h(
          "div",
          { class: "form-actions" },
          h("button", { type: "button", class: danger ? "button button-danger" : "button button-primary", onclick: () => dialog.close("confirm") }, confirmLabel),
          h("button", { type: "button", class: "button button-quiet", onclick: () => dialog.close("cancel") }, "Cancel")
        )
      )
    );
    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "confirm";
      const value = reason ? reason.value.trim().slice(0, 500) : "";
      dialog.remove();
      resolve({ confirmed, reason: value || undefined });
    });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/**
 * Runs a write: disables the button, shows progress in `status`, then the success text or the
 * server's message (a 409 conflict message is shown as is). Returns the result or null.
 */
export async function runWrite(button, status, fn, successText) {
  button?.setAttribute("disabled", "");
  mount(status, "Working…");
  try {
    const result = await fn();
    mount(status, typeof successText === "function" ? successText(result) : successText ?? "Done.");
    return result;
  } catch (error) {
    if (error?.redirecting) {
      mount(status, error.message);
      return null;
    }
    const prefix = error?.status === 409 ? "Conflict: " : "";
    mount(status, h("span", { class: "notice notice-error", role: "alert" }, `${prefix}${error?.message ?? "The action failed."}`));
    return null;
  } finally {
    button?.removeAttribute("disabled");
  }
}

/** A polite live status line for a write control. */
export function statusLine() {
  return h("span", { class: "muted write-status", role: "status", "aria-live": "polite" });
}

/** Notice shown instead of write controls when remote writes are disabled. */
export function writesDisabledNotice() {
  return h("p", { class: "notice" }, "Remote writes are disabled on the server (HERMES_ALLOW_REMOTE_WRITES), so write actions are hidden.");
}

/** Starts the step-up redirect for `action`; swallows the "redirecting" error getWriteToken throws. */
async function startWriteStepUp(action) {
  try {
    await getWriteToken(action);
  } catch (error) {
    if (!error?.redirecting) throw error;
  }
}

/** Refreshes the write token's idle timer on every input / change inside `element`. */
export function keepWriteAlive(element) {
  element.addEventListener("input", () => touchWriteToken());
  element.addEventListener("change", () => touchWriteToken());
  return element;
}

/**
 * The "Enable write access (redirects to Auth0)" prompt shown in place of a write form while no
 * write token is in memory.
 */
export function writeAccessPrompt(action, purpose = "Editing") {
  const status = statusLine();
  const button = h("button", { type: "button", class: "button button-primary" }, "Enable write access (redirects to Auth0)");
  button.addEventListener("click", async () => {
    button.setAttribute("disabled", "");
    mount(status, "Redirecting to Auth0 for write access…");
    try {
      await startWriteStepUp(action);
    } catch (error) {
      button.removeAttribute("disabled");
      mount(status, h("span", { class: "notice notice-error", role: "alert" }, error?.message ?? "Write access could not be started."));
    }
  });
  return h(
    "div",
    { class: "write-gate" },
    h("p", { class: "muted" }, `${purpose} needs write access. Get it first: the page redirects to Auth0 and back, and anything typed before that would be lost. Write access lasts 10 minutes after the last use.`),
    h("div", { class: "form-actions" }, button, status)
  );
}

/**
 * Renders `build()` (kept alive while edited) when write access is present; otherwise the
 * writeAccessPrompt, so the step-up redirect happens before anything is typed.
 */
export function writeGate(action, build, { purpose = "Editing" } = {}) {
  return hasWriteToken() ? keepWriteAlive(build()) : writeAccessPrompt(action, purpose);
}

/**
 * True when a write token is ready. Otherwise asks before the step-up redirect (warning that
 * unsaved text is lost when `unsaved`), starts it on confirmation, and returns false so the
 * caller stops.
 */
export async function requireWriteAccess(action, { unsaved = false } = {}) {
  if (hasWriteToken()) return true;
  const answer = await confirmDialog({
    title: "Write access needed",
    message: unsaved
      ? "Write access has expired. Continuing redirects to Auth0 and back, and the unsaved text in this form will be lost: copy it first. Then repeat the save."
      : "This action needs write access. Continuing redirects to Auth0 and back; then repeat the action.",
    confirmLabel: "Redirect to Auth0",
    danger: unsaved
  });
  if (answer.confirmed) await startWriteStepUp(action);
  return false;
}
