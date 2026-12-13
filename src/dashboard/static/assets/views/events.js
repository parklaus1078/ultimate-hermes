// Events: search (POST /api/v1/admin/events/search - the text never goes into a URL), filters,
// result table with keyboard-focusable rows, "Load more" through the keyset cursor.

import { apiGet, apiPost } from "../api.js";
import { h, mount } from "../lib/dom.js";
import { truncate } from "../lib/escape.js";
import { dataTable, emptyNotice, errorNotice, eventHref, field, loading, select, sensitivityBadge, stateBadges, time } from "./common.js";

const EMPTY_FILTERS = { type: "", project: "", sensitivity: "", confidence: "", entity: "", from: "", to: "", archived: "exclude", history: false };

// Kept in memory across navigation so "back" from a detail page keeps the list.
const state = {
  q: "",
  filters: { ...EMPTY_FILTERS },
  rows: null,
  nextCursor: null,
  mode: "list",
  note: null,
  facets: null
};

function filterPayload() {
  const out = {};
  for (const [key, value] of Object.entries(state.filters)) {
    if (value === "" || value === false || value === null) continue;
    out[key] = value;
  }
  if (out.archived === "exclude") delete out.archived;
  return out;
}

function rowsFromSearch(data) {
  return (data.results ?? []).map((result) => ({ ...result.event, matchKind: result.matchKind, isHead: !result.event.supersededBy }));
}

function entityNote(data) {
  if (data.entityResolved === false) return "No entity matches that name or alias, so nothing matches the entity filter.";
  if (Array.isArray(data.entityMatches) && data.entityMatches.length > 0) {
    return `Entity filter matched: ${data.entityMatches.map((entity) => `${entity.name} (${entity.type})`).join(", ")}`;
  }
  return null;
}

async function runQuery(more) {
  if (state.q) {
    const data = await apiPost("/api/v1/admin/events/search", { q: state.q, ...filterPayload(), limit: 50 });
    state.mode = "search";
    state.rows = rowsFromSearch(data);
    state.nextCursor = null;
    state.note = [entityNote(data), data.semanticRecall && data.semanticRecall !== "enabled" ? `Semantic recall: ${data.semanticRecall}.` : null]
      .filter(Boolean)
      .join(" ");
    return;
  }
  const data = await apiGet("/api/v1/admin/events", { ...filterPayload(), limit: 50, cursor: more ? state.nextCursor : undefined });
  state.mode = "list";
  state.rows = more ? [...(state.rows ?? []), ...(data.events ?? [])] : data.events ?? [];
  state.nextCursor = data.nextCursor ?? null;
  state.note = entityNote(data);
}

function facetOptions(name, values) {
  const counts = state.facets?.[name] ?? [];
  const known = new Map(counts.map((facet) => [facet.value, facet.count]));
  const all = [...new Set([...values, ...known.keys()])];
  return [["", "Any"], ...all.map((value) => [value, known.has(value) ? `${value} (${known.get(value)})` : value])];
}

const TYPES = ["project", "ticket", "document", "decision", "incident", "legal", "career", "purchase", "research", "communication", "system", "source", "project_update", "event", "checkpoint"];
const SENSITIVITIES = ["public", "personal", "confidential", "legal_sensitive"];
const CONFIDENCES = ["human_confirmed", "imported", "agent_inferred"];

function renderForm(container, ctx) {
  const projectList = h("datalist", { id: "project-options" }, (state.facets?.projects ?? []).map((facet) => h("option", { value: facet.value })));
  const form = h(
    "form",
    {
      class: "filters",
      role: "search",
      "aria-label": "Search and filter events",
      onsubmit: (event) => {
        event.preventDefault();
        const data = new FormData(form);
        state.q = String(data.get("q") ?? "").trim();
        state.filters = {
          type: String(data.get("type") ?? ""),
          project: String(data.get("project") ?? "").trim(),
          sensitivity: String(data.get("sensitivity") ?? ""),
          confidence: String(data.get("confidence") ?? ""),
          entity: String(data.get("entity") ?? "").trim(),
          from: String(data.get("from") ?? ""),
          to: String(data.get("to") ?? ""),
          archived: String(data.get("archived") ?? "exclude"),
          history: data.get("history") === "on"
        };
        void load(container, ctx, false);
      }
    },
    h(
      "div",
      { class: "search-row" },
      field("Search", h("input", { id: "q", name: "q", type: "search", value: state.q, maxlength: "1000", autocomplete: "off", placeholder: "Words, names, phrases…" })),
      h("button", { type: "submit", class: "button button-primary" }, "Search")
    ),
    h(
      "div",
      { class: "filter-grid" },
      field("Type", select("type", facetOptions("types", TYPES), state.filters.type)),
      field("Project", h("input", { id: "project", name: "project", type: "text", list: "project-options", value: state.filters.project, maxlength: "200", autocomplete: "off" })),
      field("Sensitivity", select("sensitivity", facetOptions("sensitivities", SENSITIVITIES), state.filters.sensitivity)),
      field("Confidence", select("confidence", facetOptions("confidences", CONFIDENCES), state.filters.confidence)),
      field("Entity", h("input", { id: "entity", name: "entity", type: "text", value: state.filters.entity, maxlength: "200", autocomplete: "off" }), "name or alias"),
      field("From", h("input", { id: "from", name: "from", type: "date", value: state.filters.from })),
      field("To", h("input", { id: "to", name: "to", type: "date", value: state.filters.to })),
      field(
        "Archived",
        select("archived", [["exclude", "Hide archived"], ["include", "Include archived"], ["only", "Only archived"]], state.filters.archived)
      ),
      h(
        "div",
        { class: "field field-check" },
        h("input", { id: "history", name: "history", type: "checkbox", checked: state.filters.history }),
        h("label", { for: "history" }, "Include older versions")
      )
    ),
    projectList,
    h(
      "div",
      { class: "form-actions" },
      h(
        "button",
        {
          type: "button",
          class: "button button-quiet",
          onclick: () => {
            state.q = "";
            state.filters = { ...EMPTY_FILTERS };
            void load(container, ctx, false, true);
          }
        },
        "Reset"
      )
    )
  );
  return form;
}

function renderResults(ctx) {
  if (state.rows === null) return loading();
  const columns = [
    { label: "Occurred", cell: (row) => time(row.occurredAt) },
    {
      label: "Title",
      cell: (row) =>
        h(
          "div",
          { class: "title-cell" },
          h("a", { href: eventHref(row.id) }, truncate(row.title, 140)),
          row.summary ? h("span", { class: "summary" }, truncate(row.summary, 180)) : null
        )
    },
    { label: "Type", cell: (row) => row.type },
    { label: "Project", cell: (row) => row.project ?? "" },
    { label: "Sensitivity", cell: (row) => sensitivityBadge(row.sensitivity) },
    { label: "Confidence", cell: (row) => row.confidence },
    { label: "State", cell: (row) => h("span", { class: "badges" }, stateBadges(row), row.matchKind ? h("span", { class: "badge badge-muted" }, row.matchKind) : null) }
  ];
  const parts = [];
  if (state.note) parts.push(h("p", { class: "notice" }, state.note));
  if (state.rows.length === 0) {
    parts.push(emptyNotice(state.mode === "search" ? "No events match this search." : "No events match these filters."));
    return parts;
  }
  parts.push(
    h("p", { class: "muted result-count" }, state.mode === "search" ? `${state.rows.length} best matches (ranked)` : `${state.rows.length} events, newest first`),
    dataTable({
      caption: "Events",
      columns,
      rows: state.rows,
      rowLabel: (row) => `Open event ${row.title}`,
      onRow: (row) => {
        window.location.hash = eventHref(row.id);
      }
    })
  );
  if (state.nextCursor) {
    parts.push(
      h(
        "div",
        { class: "form-actions" },
        h(
          "button",
          {
            type: "button",
            class: "button",
            onclick: async (event) => {
              event.currentTarget.setAttribute("disabled", "");
              await load(document.getElementById("main"), ctx, true);
            }
          },
          "Load more"
        )
      )
    );
  }
  return parts;
}

let currentResults = null;

async function load(container, ctx, more, rerenderForm = false) {
  if (rerenderForm) {
    await renderEvents(container, ctx, { reload: true });
    return;
  }
  if (!more) state.rows = null;
  if (currentResults) mount(currentResults, loading());
  try {
    await runQuery(more);
    if (!ctx.isCurrent()) return;
    if (currentResults) mount(currentResults, renderResults(ctx));
    ctx.announce(`${state.rows?.length ?? 0} events shown.`);
  } catch (error) {
    if (!ctx.isCurrent() || error?.status === 401) return;
    if (currentResults) mount(currentResults, errorNotice(error));
  }
}

export async function renderEvents(container, ctx, options = {}) {
  if (!state.facets) {
    try {
      state.facets = await apiGet("/api/v1/admin/facets");
    } catch (error) {
      if (error?.status === 401) throw error;
      state.facets = null;
    }
  }
  if (!ctx.isCurrent()) return;
  currentResults = h("div", { class: "results", "aria-live": "polite" });
  mount(container, h("section", { class: "panel", "aria-labelledby": "events-title" }, h("h1", { id: "events-title" }, "Events"), renderForm(container, ctx)), h("section", { class: "panel" }, currentResults));
  if (state.rows === null || options.reload) {
    await load(container, ctx, false);
  } else {
    mount(currentResults, renderResults(ctx));
  }
}
