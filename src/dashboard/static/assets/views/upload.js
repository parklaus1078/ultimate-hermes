// Upload (#/upload): sends one file as application/octet-stream to /api/v1/admin/uploads with the
// metadata in the X-Life-Archive-Upload-Meta header (base64url JSON, nothing in the URL). The
// size and type are checked here against health.limits first; the server checks them again.
// The form is shown only once write access is present, so the step-up redirect happens before a
// file is chosen or anything is typed.

import { apiUpload } from "../api.js";
import { h, mount } from "../lib/dom.js";
import { formatBytes } from "../lib/escape.js";
import { SENSITIVITIES } from "../lib/values.js";
import { errorNotice, eventHref, field, loading, select } from "./common.js";
import { hasWriteToken } from "../auth.js";
import { keepWriteAlive, loadWriteState, requireWriteAccess, runWrite, statusLine, writeAccessPrompt, writesDisabledNotice } from "./write.js";

function base64UrlJson(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function renderUpload(container, ctx) {
  mount(container, h("section", { class: "panel" }, h("h1", null, "Upload"), loading()));
  let writeState;
  try {
    writeState = await loadWriteState({ fresh: true });
  } catch (error) {
    if (error?.status === 401) throw error;
    if (ctx.isCurrent()) mount(container, h("section", { class: "panel" }, h("h1", null, "Upload"), errorNotice(error)));
    return;
  }
  if (!ctx.isCurrent()) return;
  if (!writeState.writesEnabled) {
    mount(container, h("section", { class: "panel" }, h("h1", null, "Upload"), writesDisabledNotice()));
    return;
  }
  const limits = writeState.limits;
  if (!hasWriteToken()) {
    ctx.announce("Upload");
    mount(container, h("section", { class: "panel", "aria-labelledby": "upload-title-h" }, h("h1", { id: "upload-title-h" }, "Upload"), writeAccessPrompt("upload", "Uploading a file")));
    return;
  }
  const file = h("input", { type: "file", id: "upload-file", accept: (limits.uploadAllowedMime ?? []).join(",") });
  const mode = select("upload-mode", [["new", "Create a new document event"], ["attach", "Attach to an existing event"]], "new");
  const title = h("input", { type: "text", id: "upload-title", maxlength: "500", autocomplete: "off" });
  const summary = h("input", { type: "text", id: "upload-summary", maxlength: "4000", autocomplete: "off" });
  const project = h("input", { type: "text", id: "upload-project", maxlength: "200", autocomplete: "off" });
  const sensitivity = select("upload-sensitivity", SENSITIVITIES, "personal");
  const eventId = h("input", { type: "text", id: "upload-event", maxlength: "200", placeholder: "life_evt_...", autocomplete: "off" });
  const newFields = h("div", { class: "filter-grid" }, field("Title", title), field("Summary", summary), field("Project", project), field("Sensitivity", sensitivity));
  const attachFields = h("div", { class: "filter-grid", hidden: true }, field("Event id", eventId));
  mode.addEventListener("change", () => {
    newFields.hidden = mode.value !== "new";
    attachFields.hidden = mode.value !== "attach";
  });
  const status = statusLine();
  const result = h("div", null);
  const send = h("button", { type: "button", class: "button button-primary" }, "Upload");
  send.addEventListener("click", async () => {
    mount(result);
    const chosen = file.files?.[0];
    if (!chosen) {
      mount(status, "Choose a file first.");
      return;
    }
    const mime = (chosen.type || "application/octet-stream").toLowerCase();
    if (!(limits.uploadAllowedMime ?? []).includes(mime)) {
      mount(status, h("span", { class: "notice notice-error", role: "alert" }, `Files of type ${mime} are not accepted. Allowed: ${(limits.uploadAllowedMime ?? []).join(", ")}.`));
      return;
    }
    if (chosen.size === 0 || chosen.size > limits.uploadMaxBytes) {
      mount(status, h("span", { class: "notice notice-error", role: "alert" }, `The file must be between 1 byte and ${formatBytes(limits.uploadMaxBytes)}.`));
      return;
    }
    const meta = { mime, filename: chosen.name.slice(0, 300) };
    if (mode.value === "attach") {
      if (!eventId.value.trim()) {
        mount(status, "Enter the event id to attach the file to.");
        return;
      }
      meta.event_id = eventId.value.trim();
    } else {
      meta.title = title.value.trim() || chosen.name.slice(0, 500);
      if (summary.value.trim()) meta.summary = summary.value.trim();
      if (project.value.trim()) meta.project = project.value.trim();
      meta.sensitivity = sensitivity.value;
    }
    if (!(await requireWriteAccess("upload", { unsaved: true }))) return;
    const bytes = new Uint8Array(await chosen.arrayBuffer());
    meta.sha256 = await sha256Hex(bytes);
    const response = await runWrite(send, status, () => apiUpload(bytes, base64UrlJson(meta), "upload"), "Uploaded.");
    if (response?.event?.id) {
      mount(
        result,
        h("p", { class: "notice" }, `Stored ${formatBytes(response.blob.byteSize)} (${response.blob.stored === "exists" ? "already stored" : "new"}); extraction ${response.extraction.status}. `, h("a", { href: eventHref(response.event.id) }, "Open the event"))
      );
    }
  });
  ctx.announce("Upload");
  mount(
    container,
    keepWriteAlive(h(
      "section",
      { class: "panel", "aria-labelledby": "upload-title-h" },
      h("h1", { id: "upload-title-h" }, "Upload"),
      h("p", { class: "muted" }, `Up to ${formatBytes(limits.uploadMaxBytes)}; types: ${(limits.uploadAllowedMime ?? []).join(", ")}. Bytes are stored content-addressed and never deleted by the dashboard.`),
      field("File", file),
      field("Where", mode),
      newFields,
      attachFields,
      h("div", { class: "form-actions" }, send, status),
      result
    ))
  );
}
