// Duplicates (#/duplicates): content-hash groups of current versions and embedding near-duplicate
// pairs. Pick the event to keep (the winner) and merge the others into it: each loser gets a
// duplicate_of edge to the winner, its sources, entity links and edges move to the winner, and it
// is archived (never deleted).

import { apiGet, apiWrite } from "../api.js";
import { h, mount } from "../lib/dom.js";
import { truncate } from "../lib/escape.js";
import { badge, emptyNotice, errorNotice, eventHref, loading, sectionTitle, time } from "./common.js";
import { confirmDialog, loadWriteState, requireWriteAccess, runWrite, statusLine, writesDisabledNotice } from "./write.js";

let seq = 0;

function mergeControls(events, writesEnabled, onDone) {
  if (!writesEnabled) return null;
  const name = `winner-${++seq}`;
  const radios = events.map((event, index) =>
    h("input", { type: "radio", name, id: `${name}-${index}`, value: event.id, checked: index === 0 })
  );
  const status = statusLine();
  const merge = h("button", { type: "button", class: "button button-danger" }, "Merge into the selected event");
  merge.addEventListener("click", async () => {
    const winner = radios.find((radio) => radio.checked)?.value;
    if (!winner) return;
    const loserIds = events.map((event) => event.id).filter((id) => id !== winner);
    if (!(await requireWriteAccess("events-merge"))) return;
    const answer = await confirmDialog({
      title: "Merge duplicates?",
      message: `${loserIds.length} event(s) get a duplicate_of edge to the selected event, their sources, entity links and edges are copied to it, and they are archived. Nothing is deleted.`,
      confirmLabel: "Merge",
      danger: true,
      withReason: true
    });
    if (!answer.confirmed) return;
    const result = await runWrite(merge, status, () => apiWrite("POST", "/api/v1/admin/events/merge", { winnerId: winner, loserIds, ...(answer.reason ? { reason: answer.reason } : {}) }, "events-merge"), "Merged.");
    if (result) onDone();
  });
  return {
    radioFor: (index) => radios[index],
    footer: h("div", { class: "form-actions" }, merge, status)
  };
}

function groupBlock(events, title, writesEnabled, onDone) {
  const controls = mergeControls(events, writesEnabled, onDone);
  return h(
    "li",
    { class: "dup-group" },
    h("h3", null, title),
    h(
      "ul",
      { class: "plain-list" },
      events.map((event, index) =>
        h(
          "li",
          { class: "dup-item" },
          controls ? [controls.radioFor(index), " ", h("label", { for: controls.radioFor(index).getAttribute("id") }, "keep")] : null,
          " ",
          h("a", { href: eventHref(event.id) }, truncate(event.title, 140)),
          event.type ? [" ", badge(event.type, "muted")] : null,
          event.project ? h("span", { class: "muted" }, ` - ${event.project}`) : null,
          event.createdAt ? [" ", time(event.createdAt)] : null
        )
      )
    ),
    controls?.footer ?? null
  );
}

export async function renderDuplicates(container, ctx) {
  mount(container, h("section", { class: "panel" }, h("h1", null, "Duplicates"), loading()));
  let data;
  let writeState;
  try {
    [data, writeState] = await Promise.all([apiGet("/api/v1/admin/duplicates"), loadWriteState()]);
  } catch (error) {
    if (error?.status === 401) throw error;
    if (ctx.isCurrent()) mount(container, h("section", { class: "panel" }, h("h1", null, "Duplicates"), errorNotice(error)));
    return;
  }
  if (!ctx.isCurrent()) return;
  const reload = () => {
    if (ctx.isCurrent()) void renderDuplicates(container, ctx);
  };
  ctx.announce("Duplicates loaded.");
  mount(
    container,
    h(
      "section",
      { class: "panel", "aria-labelledby": "dup-title" },
      h("h1", { id: "dup-title" }, "Duplicates"),
      writeState.writesEnabled ? null : writesDisabledNotice(),
      sectionTitle("Identical content", "dup-hash-title"),
      data.groups.length === 0
        ? emptyNotice("No current versions share the same content.")
        : h("ul", { class: "plain-list dup-list" }, data.groups.map((group, index) => groupBlock(group.events, `Group ${index + 1} (${group.count} events)`, writeState.writesEnabled, reload))),
      sectionTitle("Similar content (embeddings)", "dup-near-title"),
      !data.semantic
        ? emptyNotice("Embeddings are disabled, so similar-content pairs cannot be computed.")
        : data.nearDuplicates.length === 0
          ? emptyNotice(`No pairs with cosine similarity of at least ${data.threshold}.`)
          : h(
              "ul",
              { class: "plain-list dup-list" },
              data.nearDuplicates.map((pair) => groupBlock([pair.a, pair.b], `Similarity ${pair.similarity}`, writeState.writesEnabled, reload))
            )
    )
  );
}
