// Small building blocks shared by the views. Everything renders through lib/dom.js.

import { h } from "../lib/dom.js";
import { formatDateTime } from "../lib/escape.js";

export function eventHref(id) {
  return `#/events/${encodeURIComponent(id)}`;
}

export function graphHref(project) {
  return project ? `#/graph?project=${encodeURIComponent(project)}` : "#/graph";
}

export function badge(text, variant = "") {
  return h("span", { class: variant ? `badge badge-${variant}` : "badge" }, text);
}

export function sensitivityBadge(value) {
  const variant = value === "legal_sensitive" ? "danger" : value === "confidential" ? "warn" : value === "public" ? "ok" : "";
  return badge(value, variant);
}

/** Flags of an event row: archived / superseded. */
export function stateBadges(item) {
  return [
    item.archived || item.archivedAt ? badge("archived", "danger") : null,
    item.supersededBy || item.isHead === false ? badge("superseded", "muted") : null
  ];
}

export function time(value) {
  if (!value) return h("span", { class: "muted" }, "-");
  const date = new Date(value);
  return h("time", { datetime: Number.isNaN(date.getTime()) ? false : date.toISOString() }, formatDateTime(value));
}

export function sectionTitle(text, id) {
  return h("h2", { id, class: "section-title" }, text);
}

export function loading(text = "Loading…") {
  return h("p", { class: "muted", role: "status" }, text);
}

export function errorNotice(error) {
  return h("p", { class: "notice notice-error", role: "alert" }, error?.message ?? String(error));
}

export function emptyNotice(text) {
  return h("p", { class: "muted empty" }, text);
}

/** Definition list from [label, value] pairs (value: string | Node | null). */
export function definitionList(pairs) {
  return h(
    "dl",
    { class: "deflist" },
    pairs
      .filter(([, value]) => value !== undefined)
      .map(([label, value]) => [h("dt", null, label), h("dd", null, value === null || value === "" ? h("span", { class: "muted" }, "-") : value)])
  );
}

/**
 * A table with a caption. columns: [{ label, cell(row) }]. onRow(row) makes rows focusable and
 * activatable with Enter / Space / click.
 */
export function dataTable({ caption, columns, rows, onRow, rowLabel }) {
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: "table" },
      h("caption", { class: caption?.visible ? "" : "sr-only" }, caption?.text ?? caption ?? ""),
      h("thead", null, h("tr", null, columns.map((column) => h("th", { scope: "col" }, column.label)))),
      h(
        "tbody",
        null,
        rows.map((row) => {
          const attrs = onRow
            ? {
                tabindex: "0",
                class: "row-link",
                "aria-label": rowLabel ? rowLabel(row) : false,
                onclick: (event) => {
                  if (event.target instanceof Element && event.target.closest("a, button")) return;
                  onRow(row);
                },
                onkeydown: (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onRow(row);
                  }
                }
              }
            : null;
          return h("tr", attrs, columns.map((column) => h("td", { "data-label": column.label }, column.cell(row))));
        })
      )
    )
  );
}

/** Labelled form field wrapper. */
export function field(label, control, hint) {
  const id = control.getAttribute("id");
  return h("div", { class: "field" }, h("label", { for: id }, label), control, hint ? h("span", { class: "hint" }, hint) : null);
}

export function select(id, options, value, extra = {}) {
  return h(
    "select",
    { id, name: id, ...extra },
    options.map((option) => {
      const [optValue, optLabel] = Array.isArray(option) ? option : [option, option];
      return h("option", { value: optValue, selected: optValue === value }, optLabel);
    })
  );
}
