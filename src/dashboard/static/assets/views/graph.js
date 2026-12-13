// Graph (#/graph?project=<name>): the project's events and their one-hop neighbourhood as an
// SVG lane diagram (ticket / checkpoint / decision / other), supersedes edges dashed, plus a
// text list of the same nodes and edges for keyboard and screen-reader use.

import { apiGet } from "../api.js";
import { h, mount, s } from "../lib/dom.js";
import { formatDateTime, truncate } from "../lib/escape.js";
import { GRAPH_LANES, layoutGraph } from "../lib/graphLayout.js";
import { badge, emptyNotice, errorNotice, eventHref, field, graphHref, loading, sectionTitle } from "./common.js";

const LANE_LABELS = { ticket: "Tickets", checkpoint: "Checkpoints", decision: "Decisions", other: "Other events" };

function open(id) {
  window.location.hash = eventHref(id);
}

function svgGraph(graph) {
  const layout = layoutGraph(graph.nodes, graph.edges);
  const titles = new Map(graph.nodes.map((node) => [node.id, node.title]));
  return s(
    "svg",
    {
      class: "graph-svg",
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      width: String(layout.width),
      height: String(layout.height),
      role: "group",
      "aria-label": `Graph of ${layout.nodes.length} events and ${layout.edges.length} edges`
    },
    s(
      "defs",
      null,
      s("marker", { id: "arrow", viewBox: "0 0 10 10", refX: "16", refY: "5", markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" }, s("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "arrow-head" }))
    ),
    layout.lanes.map((lane) =>
      s(
        "g",
        { class: "lane" },
        s("line", { x1: "0", x2: String(layout.width), y1: String(lane.y), y2: String(lane.y), class: "lane-line" }),
        s("text", { x: "12", y: String(lane.y - 30), class: "lane-label" }, LANE_LABELS[lane.kind])
      )
    ),
    layout.edges.map((edge) =>
      s(
        "line",
        {
          x1: String(edge.x1),
          y1: String(edge.y1),
          x2: String(edge.x2),
          y2: String(edge.y2),
          class: edge.dashed ? "edge edge-supersedes" : "edge",
          "marker-end": "url(#arrow)"
        },
        s("title", null, `${truncate(titles.get(edge.fromId) ?? edge.fromId, 60)} ${edge.relation} ${truncate(titles.get(edge.toId) ?? edge.toId, 60)}`)
      )
    ),
    layout.nodes.map((node) =>
      s(
        "g",
        {
          class: `node node-${node.kind}${node.isHead ? "" : " node-old"}${node.archived ? " node-archived" : ""}${node.depth === 0 ? " node-seed" : ""}`,
          transform: `translate(${node.x} ${node.y})`,
          tabindex: "0",
          role: "link",
          "aria-label": `${node.title} (${node.type}, ${formatDateTime(node.occurredAt)})${node.isHead ? "" : ", older version"}${node.archived ? ", archived" : ""}`,
          onclick: () => open(node.id),
          onkeydown: (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              open(node.id);
            }
          }
        },
        s("title", null, `${node.title}\n${node.type} - ${formatDateTime(node.occurredAt)}`),
        s("circle", { r: node.depth === 0 ? "9" : "7", class: "node-dot" }),
        s("text", { x: "0", y: "-14", class: "node-label", "text-anchor": "middle" }, truncate(node.title, 18))
      )
    )
  );
}

function legend() {
  return h(
    "ul",
    { class: "legend", "aria-label": "Legend" },
    GRAPH_LANES.map((kind) => h("li", null, h("span", { class: `legend-dot legend-${kind}`, "aria-hidden": "true" }), LANE_LABELS[kind])),
    h("li", null, h("span", { class: "legend-line", "aria-hidden": "true" }), "edge"),
    h("li", null, h("span", { class: "legend-line legend-dashed", "aria-hidden": "true" }), "supersedes (newer to older)"),
    h("li", null, h("span", { class: "legend-dot legend-old", "aria-hidden": "true" }), "older version / archived")
  );
}

function textList(graph) {
  const titles = new Map(graph.nodes.map((node) => [node.id, node.title]));
  return h(
    "div",
    { class: "two-col" },
    h(
      "div",
      null,
      h("h3", null, "Events"),
      GRAPH_LANES.map((kind) => {
        const nodes = graph.nodes.filter((node) => node.kind === kind);
        if (nodes.length === 0) return null;
        return h(
          "div",
          null,
          h("h4", null, LANE_LABELS[kind]),
          h(
            "ul",
            { class: "plain-list" },
            nodes.map((node) =>
              h(
                "li",
                null,
                h("a", { href: eventHref(node.id) }, truncate(node.title, 120)),
                h("span", { class: "muted" }, ` ${formatDateTime(node.occurredAt)}`),
                node.isHead ? null : [" ", badge("older", "muted")],
                node.archived ? [" ", badge("archived", "danger")] : null
              )
            )
          )
        );
      })
    ),
    h(
      "div",
      null,
      h("h3", null, "Edges"),
      graph.edges.length === 0
        ? emptyNotice("No edges between these events.")
        : h(
            "ul",
            { class: "plain-list" },
            graph.edges.map((edge) =>
              h(
                "li",
                null,
                h("a", { href: eventHref(edge.fromId) }, truncate(titles.get(edge.fromId) ?? edge.fromId, 60)),
                " ",
                badge(edge.relation, edge.relation === "supersedes" ? "muted" : ""),
                " ",
                h("a", { href: eventHref(edge.toId) }, truncate(titles.get(edge.toId) ?? edge.toId, 60))
              )
            )
          )
    )
  );
}

export async function renderGraph(container, ctx) {
  const project = (ctx.params.get("project") ?? "").trim().slice(0, 200);
  const results = h("div", { class: "results" }, loading());
  const input = h("input", { id: "graph-project", name: "project", type: "text", value: project, maxlength: "200", autocomplete: "off", list: "graph-projects" });
  const projects = h("datalist", { id: "graph-projects" });
  mount(
    container,
    h(
      "section",
      { class: "panel", "aria-labelledby": "graph-title" },
      h("h1", { id: "graph-title" }, project ? `Graph: ${project}` : "Graph"),
      h(
        "form",
        {
          class: "inline-form",
          onsubmit: (event) => {
            event.preventDefault();
            window.location.hash = graphHref(input.value.trim());
          }
        },
        field("Project", input, "empty = the newest events"),
        projects,
        h("button", { type: "submit", class: "button button-primary" }, "Show")
      )
    ),
    h("section", { class: "panel" }, results)
  );
  apiGet("/api/v1/admin/facets")
    .then((facets) => {
      if (ctx.isCurrent()) mount(projects, (facets.projects ?? []).map((facet) => h("option", { value: facet.value })));
    })
    .catch(() => undefined);
  let graph;
  try {
    graph = await apiGet("/api/v1/admin/graph", { project: project || undefined, limit: 150 });
  } catch (error) {
    if (error?.status === 401) throw error;
    if (ctx.isCurrent()) mount(results, errorNotice(error));
    return;
  }
  if (!ctx.isCurrent()) return;
  if (!graph.nodes || graph.nodes.length === 0) {
    mount(results, emptyNotice(project ? "No events match this project." : "The archive has no events yet."));
    return;
  }
  ctx.announce(`Graph with ${graph.nodes.length} events.`);
  mount(
    results,
    graph.truncated ? h("p", { class: "notice" }, "The graph was cut at the node limit; narrow it with a project.") : null,
    legend(),
    h("div", { class: "graph-scroll", tabindex: "0", role: "region", "aria-label": "Graph (scrolls horizontally)" }, svgGraph(graph)),
    sectionTitle("As a list", "graph-list-title"),
    textList(graph)
  );
}
