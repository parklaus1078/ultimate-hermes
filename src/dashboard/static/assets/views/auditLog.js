// Audit log (#/audit): life_audit_log newest first, filterable by action and target id. Rows hold
// ids, enums and digests ({chars, sha256}) only, never archive text.

import { apiGet } from "../api.js";
import { h, mount } from "../lib/dom.js";
import { truncate } from "../lib/escape.js";
import { badge, dataTable, emptyNotice, errorNotice, field, loading, time } from "./common.js";

function compactJson(value) {
  try {
    return truncate(JSON.stringify(value ?? {}), 300);
  } catch {
    return "";
  }
}

export async function renderAuditLog(container, ctx) {
  const action = h("input", { type: "text", id: "audit-action", maxlength: "200", autocomplete: "off", placeholder: "event.archive" });
  const target = h("input", { type: "text", id: "audit-target", maxlength: "200", autocomplete: "off" });
  const results = h("div", null);
  const more = h("div", null);
  let rows = [];
  let cursor = null;

  async function load(append) {
    if (!append) {
      rows = [];
      cursor = null;
      mount(results, loading());
    }
    try {
      const data = await apiGet("/api/v1/admin/audit-log", {
        limit: 50,
        action: action.value.trim() || undefined,
        target_id: target.value.trim() || undefined,
        cursor: append ? cursor : undefined
      });
      if (!ctx.isCurrent()) return;
      rows = [...rows, ...data.entries];
      cursor = data.nextCursor;
      mount(
        results,
        rows.length === 0
          ? emptyNotice("No audit rows.")
          : dataTable({
              caption: "Audit log, newest first",
              columns: [
                { label: "When", cell: (row) => time(row.createdAt) },
                { label: "Action", cell: (row) => badge(row.action, row.action.endsWith(".archive") || row.action.endsWith(".purge") ? "warn" : "") },
                { label: "Actor", cell: (row) => truncate(row.actor, 60) },
                { label: "Target", cell: (row) => (row.targetId ? h("span", { class: "mono" }, `${row.targetType ?? ""} ${truncate(row.targetId, 80)}`) : "-") },
                { label: "Input", cell: (row) => h("span", { class: "mono" }, compactJson(row.input)) },
                { label: "Output", cell: (row) => h("span", { class: "mono" }, compactJson(row.output)) }
              ],
              rows
            })
      );
      mount(more, cursor ? h("button", { type: "button", class: "button", onclick: () => void load(true) }, "Load more") : null);
    } catch (error) {
      if (error?.status === 401) throw error;
      if (ctx.isCurrent()) mount(results, errorNotice(error));
    }
  }

  const filter = h("button", { type: "button", class: "button button-primary", onclick: () => void load(false) }, "Filter");
  mount(
    container,
    h(
      "section",
      { class: "panel", "aria-labelledby": "audit-title" },
      h("h1", { id: "audit-title" }, "Audit log"),
      h("p", { class: "muted" }, "Every dashboard write, every archive / restore (recorded by the database trigger), exports and purges."),
      h("div", { class: "inline-form" }, field("Action", action), field("Target id", target), filter),
      results,
      more
    )
  );
  ctx.announce("Audit log");
  await load(false);
}
