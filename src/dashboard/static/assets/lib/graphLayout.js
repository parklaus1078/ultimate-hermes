// Deterministic lane layout for the project graph: one horizontal lane per kind (ticket,
// checkpoint, decision, other), nodes placed left to right by occurredAt (ties by id), so the
// same graph always gets the same picture whatever order the server returned it in.

export const GRAPH_LANES = ["ticket", "checkpoint", "decision", "other"];

const DEFAULTS = { columnGap: 64, laneHeight: 96, marginX: 120, marginY: 36, stagger: 24, minWidth: 640 };

function kindOf(node) {
  return GRAPH_LANES.includes(node.kind) ? node.kind : "other";
}

function timeOf(node) {
  const t = new Date(node.occurredAt).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * nodes: [{ id, kind, occurredAt, ... }], edges: [{ id, fromId, toId, relation }].
 * Returns { width, height, lanes: [{ kind, y }], nodes: [{ ...node, x, y }], edges: [{ ...edge, x1, y1, x2, y2, dashed }] }.
 * Edges whose ends are not both nodes are dropped.
 */
export function layoutGraph(nodes, edges, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const sorted = [...nodes].sort((a, b) => timeOf(a) - timeOf(b) || String(a.id).localeCompare(String(b.id)));
  const lanes = GRAPH_LANES.map((kind, index) => ({ kind, y: o.marginY + index * o.laneHeight + o.laneHeight / 2 }));
  const laneY = new Map(lanes.map((lane) => [lane.kind, lane.y]));
  const perLane = new Map();
  const placed = sorted.map((node, column) => {
    const kind = kindOf(node);
    const count = perLane.get(kind) ?? 0;
    perLane.set(kind, count + 1);
    // Alternate up / down inside the lane so neighbouring labels do not collide.
    const offset = count % 2 === 0 ? -o.stagger / 2 : o.stagger / 2;
    return { ...node, kind, x: o.marginX + column * o.columnGap, y: laneY.get(kind) + offset };
  });
  const byId = new Map(placed.map((node) => [node.id, node]));
  const laidEdges = [...edges]
    .filter((edge) => byId.has(edge.fromId) && byId.has(edge.toId))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((edge) => {
      const from = byId.get(edge.fromId);
      const to = byId.get(edge.toId);
      return { ...edge, x1: from.x, y1: from.y, x2: to.x, y2: to.y, dashed: edge.relation === "supersedes" };
    });
  const width = Math.max(o.minWidth, o.marginX * 2 + Math.max(0, placed.length - 1) * o.columnGap);
  const height = o.marginY * 2 + GRAPH_LANES.length * o.laneHeight;
  return { width, height, lanes, nodes: placed, edges: laidEdges };
}
