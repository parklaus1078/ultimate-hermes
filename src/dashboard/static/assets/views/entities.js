// Entities (#/entities, #/entities/<id>): canonical entities with search, a detail page with
// linked events and related entities, and "merge into..." (append-only merge redirect; the
// merged entity's name becomes an alias of the target).

import { apiGet, apiPost, apiWrite } from "../api.js";
import { h, mount } from "../lib/dom.js";
import { truncate } from "../lib/escape.js";
import { badge, dataTable, emptyNotice, errorNotice, eventHref, field, loading, sectionTitle, select, time } from "./common.js";
import { confirmDialog, loadWriteState, requireWriteAccess, runWrite, statusLine, writesDisabledNotice } from "./write.js";

const TYPES = ["", "person", "project", "organization", "tool", "concept"];

export function entityHref(id) {
  return `#/entities/${encodeURIComponent(id)}`;
}

export async function renderEntities(container, ctx) {
  const q = h("input", { type: "search", id: "entity-q", maxlength: "200", autocomplete: "off" });
  const type = select("entity-type", TYPES.map((value) => [value, value || "any type"]), "");
  const results = h("div", { class: "results" });
  const more = h("div", null);
  let cursor = null;
  let rows = [];

  async function load(append) {
    if (!append) {
      rows = [];
      cursor = null;
      mount(results, loading());
    }
    try {
      const data = await apiPost("/api/v1/admin/entities/search", {
        ...(q.value.trim() ? { q: q.value.trim() } : {}),
        ...(type.value ? { type: type.value } : {}),
        limit: 50,
        ...(append && cursor ? { cursor } : {})
      });
      if (!ctx.isCurrent()) return;
      rows = [...rows, ...data.entities];
      cursor = data.nextCursor;
      mount(
        results,
        rows.length === 0
          ? emptyNotice("No entities.")
          : dataTable({
              caption: "Entities",
              columns: [
                { label: "Name", cell: (row) => h("a", { href: entityHref(row.id) }, truncate(row.name, 120)) },
                { label: "Type", cell: (row) => badge(row.type, "muted") },
                { label: "Aliases", cell: (row) => truncate(row.aliases.join(", "), 160) },
                { label: "Events", cell: (row) => String(row.events) }
              ],
              rows,
              onRow: (row) => {
                window.location.hash = entityHref(row.id);
              },
              rowLabel: (row) => `Open entity ${row.name}`
            })
      );
      mount(more, cursor ? h("button", { type: "button", class: "button", onclick: () => void load(true) }, "Load more") : null);
    } catch (error) {
      if (error?.status === 401) throw error;
      if (ctx.isCurrent()) mount(results, errorNotice(error));
    }
  }

  const search = h("button", { type: "button", class: "button button-primary", onclick: () => void load(false) }, "Search");
  q.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void load(false);
  });
  mount(
    container,
    h(
      "section",
      { class: "panel", "aria-labelledby": "entities-title" },
      h("h1", { id: "entities-title" }, "Entities"),
      h("div", { class: "inline-form" }, field("Name or alias contains", q), field("Type", type), search),
      results,
      more
    )
  );
  ctx.announce("Entities");
  await load(false);
}

export async function renderEntityDetail(container, id, ctx) {
  mount(container, h("section", { class: "panel" }, h("a", { href: "#/entities", class: "back-link" }, "Back to entities"), loading()));
  let data;
  let writeState;
  try {
    [data, writeState] = await Promise.all([apiGet(`/api/v1/admin/entities/${encodeURIComponent(id)}`), loadWriteState()]);
  } catch (error) {
    if (error?.status === 401) throw error;
    if (ctx.isCurrent()) mount(container, h("section", { class: "panel" }, h("a", { href: "#/entities", class: "back-link" }, "Back to entities"), errorNotice(error)));
    return;
  }
  if (!ctx.isCurrent()) return;
  const entity = data.entity;
  let mergeBlock = writesDisabledNotice();
  if (writeState.writesEnabled) {
    const target = h("input", { type: "text", id: "merge-into", maxlength: "200", placeholder: "life_ent_...", autocomplete: "off" });
    const status = statusLine();
    const merge = h("button", { type: "button", class: "button button-danger" }, "Merge into");
    merge.addEventListener("click", async () => {
      const intoId = target.value.trim();
      if (!intoId) {
        mount(status, "Enter the id of the entity to merge into.");
        return;
      }
      if (!(await requireWriteAccess("entity-merge", { unsaved: true }))) return;
      const answer = await confirmDialog({
        title: `Merge ${entity.name}?`,
        message: `${entity.name} becomes a redirect to ${intoId}; its name is added as an alias there. Merges are append-only and cannot be undone from the dashboard.`,
        confirmLabel: "Merge",
        danger: true
      });
      if (!answer.confirmed) return;
      const result = await runWrite(merge, status, () => apiWrite("POST", "/api/v1/admin/entities/merge", { intoId, fromIds: [entity.id] }, "entity-merge"), "Merged.");
      if (result?.intoId) window.location.hash = entityHref(result.intoId);
    });
    mergeBlock = h("div", { class: "write-form" }, h("h3", null, "Merge this entity into another"), h("div", { class: "inline-form" }, field("Target entity id", target), merge, status));
  }
  ctx.announce(`Entity ${entity.name}`);
  mount(
    container,
    h(
      "article",
      { class: "panel detail", "aria-labelledby": "entity-title" },
      h("a", { href: "#/entities", class: "back-link" }, "Back to entities"),
      h("h1", { id: "entity-title" }, entity.name),
      h("p", { class: "badges" }, badge(entity.type), data.redirectedFrom ? badge(`merged from ${data.redirectedFrom}`, "muted") : null),
      h("p", { class: "mono" }, entity.id),
      entity.aliases?.length ? h("p", null, "Aliases: ", entity.aliases.join(", ")) : null,
      entity.mergedFrom?.length ? h("p", { class: "muted" }, `Merged entities: ${entity.mergedFrom.join(", ")}`) : null,
      mergeBlock,
      sectionTitle("Events", "entity-events-title"),
      data.events.length === 0
        ? emptyNotice("No linked events.")
        : h("ul", { class: "plain-list" }, data.events.map((event) => h("li", null, time(event.occurredAt), " ", h("a", { href: eventHref(event.id) }, truncate(event.title, 140))))),
      sectionTitle("Related entities", "entity-related-title"),
      data.relatedEntities.length === 0
        ? emptyNotice("None.")
        : h("ul", { class: "chip-list" }, data.relatedEntities.map((item) => h("li", null, h("a", { href: entityHref(item.id) }, item.name), h("span", { class: "muted" }, ` (${item.type}, ${item.sharedEvents} shared)`))))
    )
  );
}
