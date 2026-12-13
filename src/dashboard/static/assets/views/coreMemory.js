// Core memory editor (#/core-memory, #/core-memory?project=<name>): one textarea per profile slot
// and the project snapshots, each with its history and a one-click Revert (which appends a new
// row copying the old content; nothing is overwritten). The dashboard is the profile editor:
// these writes are not limited by LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES.
// The text fields stay read-only until write access is present (the step-up redirect happens
// before anything is typed), and typing keeps the write token alive.

import { apiGet, apiWrite } from "../api.js";
import { h, mount } from "../lib/dom.js";
import { truncate } from "../lib/escape.js";
import { CORE_SLOTS, SNAPSHOT_STATUSES } from "../lib/values.js";
import { badge, dataTable, emptyNotice, errorNotice, field, loading, sectionTitle, select, time } from "./common.js";
import { hasWriteToken } from "../auth.js";
import { confirmDialog, keepWriteAlive, loadWriteState, requireWriteAccess, runWrite, statusLine, writeAccessPrompt, writesDisabledNotice } from "./write.js";

const SLOT_LABELS = { identity: "Identity", preferences: "Preferences", active_projects: "Active projects", notes: "Notes" };
const MAX_CHARS = 8000;

function coreHref(project) {
  return project ? `#/core-memory?project=${encodeURIComponent(project)}` : "#/core-memory";
}

function historyTable(rows, caption, writesEnabled, revert) {
  if (!rows || rows.length === 0) return emptyNotice("No history.");
  return dataTable({
    caption,
    columns: [
      { label: "Written", cell: (row) => time(row.createdAt) },
      { label: "By", cell: (row) => truncate(row.createdByProfile ?? row.metadata?.createdByProfile ?? "", 60) },
      { label: "Content", cell: (row) => truncate(row.content ?? row.summary ?? "", 200) || h("span", { class: "muted" }, "(cleared)") },
      ...(writesEnabled ? [{ label: "", cell: (row, index) => revert(row, index) }] : [])
    ],
    rows
  });
}

export async function renderCoreMemory(container, ctx) {
  const project = ctx.params.get("project")?.trim() || "";
  mount(container, h("section", { class: "panel" }, h("h1", null, "Core memory"), loading()));
  let data;
  let writeState;
  try {
    [data, writeState] = await Promise.all([apiGet("/api/v1/admin/core-memory", project ? { project } : undefined), loadWriteState()]);
  } catch (error) {
    if (error?.status === 401) throw error;
    if (ctx.isCurrent()) mount(container, h("section", { class: "panel" }, h("h1", null, "Core memory"), errorNotice(error)));
    return;
  }
  if (!ctx.isCurrent()) return;
  const writes = writeState.writesEnabled;
  // Editable only with a write token in memory, so the step-up redirect never discards typed text.
  const editing = writes && hasWriteToken();
  const reload = () => {
    if (ctx.isCurrent()) void renderCoreMemory(container, ctx);
  };

  const revertButton = (body, label) => {
    const status = statusLine();
    const button = h("button", { type: "button", class: "button button-small" }, "Revert to this");
    button.addEventListener("click", async () => {
      const answer = await confirmDialog({ title: `Revert ${label}?`, message: "A new row with this content is appended; the history keeps every earlier row." });
      if (!answer.confirmed) return;
      if (!(await requireWriteAccess("core-memory-revert"))) return;
      const result = await runWrite(button, status, () => apiWrite("POST", "/api/v1/admin/core-memory/revert", body, "core-memory-revert"), "Reverted.");
      if (result) reload();
    });
    return h("span", null, button, " ", status);
  };

  const slotBlocks = CORE_SLOTS.map((slot) => {
    const current = data.profile?.[slot]?.content ?? "";
    const area = h("textarea", { id: `slot-${slot}`, rows: "6", maxlength: String(MAX_CHARS), class: "textarea", readonly: editing ? false : true });
    area.value = current;
    const status = statusLine();
    const save = editing ? h("button", { type: "button", class: "button button-primary" }, "Save") : null;
    save?.addEventListener("click", async () => {
      if (!(await requireWriteAccess("core-memory-save", { unsaved: true }))) return;
      const result = await runWrite(save, status, () => apiWrite("PUT", "/api/v1/admin/core-memory", { scope: "profile", slot, content: area.value }, "core-memory-save"), "Saved.");
      if (result) reload();
    });
    const rows = data.history?.[slot] ?? [];
    return h(
      "section",
      { class: "core-slot", "aria-labelledby": `slot-title-${slot}` },
      h("h3", { id: `slot-title-${slot}` }, SLOT_LABELS[slot] ?? slot),
      field(`${SLOT_LABELS[slot] ?? slot} (max ${MAX_CHARS} characters; empty clears the slot)`, area),
      save ? h("div", { class: "form-actions" }, save, status) : null,
      h("details", null, h("summary", null, `History (${rows.length})`), historyTable(rows, `${slot} history`, writes, (row) => revertButton({ slot, toId: row.id }, SLOT_LABELS[slot] ?? slot)))
    );
  });

  let projectBlock = null;
  if (project) {
    const snapshot = data.project ?? null;
    const summary = h("textarea", { id: "snapshot-summary", rows: "6", maxlength: String(MAX_CHARS), class: "textarea", readonly: editing ? false : true });
    summary.value = snapshot?.summary ?? "";
    const title = h("input", { type: "text", id: "snapshot-title", maxlength: "300", value: snapshot?.title ?? "", autocomplete: "off", readonly: editing ? false : true });
    const status = select("snapshot-status", SNAPSHOT_STATUSES, snapshot?.status ?? "active");
    if (!editing) status.setAttribute("disabled", "");
    const saveStatus = statusLine();
    const save = editing ? h("button", { type: "button", class: "button button-primary" }, "Save snapshot") : null;
    save?.addEventListener("click", async () => {
      if (!(await requireWriteAccess("core-memory-save", { unsaved: true }))) return;
      const body = { scope: "project", project, content: summary.value, status: status.value, ...(title.value.trim() ? { title: title.value.trim() } : {}) };
      const result = await runWrite(save, saveStatus, () => apiWrite("PUT", "/api/v1/admin/core-memory", body, "core-memory-save"), "Saved.");
      if (result) reload();
    });
    projectBlock = h(
      "section",
      { class: "panel", "aria-labelledby": "snapshot-title-h" },
      h("a", { href: coreHref(""), class: "back-link" }, "All projects"),
      sectionTitle(`Project snapshot: ${project}`, "snapshot-title-h"),
      field("Title", title),
      field("Status", status),
      field("Summary", summary),
      save ? h("div", { class: "form-actions" }, save, saveStatus) : null,
      h("h3", null, "History"),
      historyTable(data.projectHistory ?? [], `${project} snapshot history`, writes, (row) => revertButton({ project, toId: row.id }, `the ${project} snapshot`))
    );
  }

  const newProject = h("input", { type: "text", id: "new-project", maxlength: "200", autocomplete: "off" });
  const openProject = h("button", { type: "button", class: "button" }, "Open");
  openProject.addEventListener("click", () => {
    if (newProject.value.trim()) window.location.hash = coreHref(newProject.value.trim());
  });

  const editorPanel = h(
    "section",
    { class: "panel", "aria-labelledby": "core-title" },
    h("h1", { id: "core-title" }, "Core memory"),
    writes ? (editing ? null : writeAccessPrompt("core-memory-save", "Editing core memory")) : writesDisabledNotice(),
    h("p", { class: "muted" }, "Always-loaded profile notes. Every save appends a row; the latest row per slot wins."),
    slotBlocks
  );
  if (editing) {
    keepWriteAlive(editorPanel);
    if (projectBlock) keepWriteAlive(projectBlock);
  }

  ctx.announce("Core memory loaded.");
  mount(
    container,
    editorPanel,
    projectBlock,
    h(
      "section",
      { class: "panel", "aria-labelledby": "projects-title" },
      sectionTitle("Project snapshots", "projects-title"),
      (data.allProjects ?? []).length === 0
        ? emptyNotice("No project snapshots yet.")
        : h(
            "ul",
            { class: "plain-list" },
            data.allProjects.map((item) =>
              h("li", null, h("a", { href: coreHref(item.metadata?.project ?? item.projectKey) }, item.title), " ", badge(item.status, item.status === "active" ? "ok" : "muted"), " ", time(item.createdAt))
            )
          ),
      h("div", { class: "inline-form" }, field("Open or create a project snapshot", newProject), openProject)
    )
  );
}
