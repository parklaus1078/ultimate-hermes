// Health (#/health): counts, embedding coverage, failed embeddings, events without embeddings,
// evaluation history (chart + tables) and recall volume. Every chart has a table next to it.

import { apiGet, apiWrite } from "../api.js";
import { requireWriteAccess, runWrite, statusLine } from "./write.js";
import { h, mount, s } from "../lib/dom.js";
import { formatCount, formatDateTime, truncate } from "../lib/escape.js";
import { badge, dataTable, emptyNotice, errorNotice, eventHref, loading, sectionTitle, time } from "./common.js";

function tile(label, value, note, variant) {
  return h("div", { class: variant ? `tile tile-${variant}` : "tile" }, h("span", { class: "tile-label" }, label), h("span", { class: "tile-value" }, formatCount(value)), note ? h("span", { class: "tile-note" }, note) : null);
}

function coverageMeter(embedded, missing) {
  const total = embedded + missing;
  const ratio = total > 0 ? embedded / total : 0;
  const width = 480;
  const filled = Math.round(width * ratio);
  return h(
    "figure",
    { class: "chart" },
    h("figcaption", null, `Embedding coverage: ${formatCount(embedded)} of ${formatCount(total)} eligible events (${(ratio * 100).toFixed(1)}%)`),
    s(
      "svg",
      { viewBox: `0 0 ${width} 16`, class: "meter", role: "img", "aria-label": `${(ratio * 100).toFixed(1)} percent of eligible events have embeddings` },
      s("rect", { x: "0", y: "0", width: String(width), height: "16", rx: "4", class: "meter-track" }),
      filled > 0 ? s("rect", { x: "0", y: "0", width: String(filled), height: "16", rx: "4", class: "meter-fill" }) : null
    )
  );
}

/** Line chart of golden recall@5 and MRR (both 0..1 on one axis), oldest run left. */
function evalChart(runs) {
  const points = [...runs]
    .reverse()
    .map((run) => ({
      label: formatDateTime(run.startedAt),
      recall5: Number(run.metrics?.recallAt?.["5"]),
      mrr: Number(run.metrics?.mrr)
    }))
    .filter((point) => Number.isFinite(point.recall5) || Number.isFinite(point.mrr));
  if (points.length === 0) return emptyNotice("No golden evaluation runs yet.");
  const width = 560;
  const height = 220;
  const pad = { left: 40, right: 80, top: 16, bottom: 28 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const x = (i) => pad.left + (points.length === 1 ? plotW / 2 : (i * plotW) / (points.length - 1));
  const y = (v) => pad.top + plotH - v * plotH;
  const series = [
    { key: "recall5", label: "recall@5", cls: "series-1" },
    { key: "mrr", label: "MRR", cls: "series-2" }
  ];
  const grid = [0, 0.25, 0.5, 0.75, 1].map((v) =>
    s("g", null, s("line", { x1: String(pad.left), x2: String(pad.left + plotW), y1: String(y(v)), y2: String(y(v)), class: "grid-line" }), s("text", { x: String(pad.left - 6), y: String(y(v) + 4), class: "axis-label", "text-anchor": "end" }, v.toFixed(2)))
  );
  const lines = series.map((serie) => {
    const valid = points.map((p, i) => ({ v: p[serie.key], i })).filter((p) => Number.isFinite(p.v));
    if (valid.length === 0) return null;
    const d = valid.map((p, idx) => `${idx === 0 ? "M" : "L"} ${x(p.i).toFixed(1)} ${y(p.v).toFixed(1)}`).join(" ");
    const last = valid[valid.length - 1];
    return s(
      "g",
      { class: serie.cls },
      s("path", { d, class: "series-line" }),
      valid.map((p) => s("circle", { cx: String(x(p.i)), cy: String(y(p.v)), r: "4", class: "series-dot" }, s("title", null, `${points[p.i].label}: ${serie.label} ${p.v.toFixed(3)}`))),
      s("text", { x: String(x(last.i) + 8), y: String(y(last.v) + 4), class: "series-label" }, `${serie.label} ${last.v.toFixed(2)}`)
    );
  });
  return h(
    "figure",
    { class: "chart" },
    h("figcaption", null, `Golden set: recall@5 and MRR over the last ${points.length} runs`),
    h("ul", { class: "legend" }, series.map((serie) => h("li", null, h("span", { class: `legend-swatch ${serie.cls}`, "aria-hidden": "true" }), serie.label))),
    s("svg", { viewBox: `0 0 ${width} ${height}`, class: "line-chart", role: "img", "aria-label": "Golden evaluation history; the table below has the values" }, grid, lines)
  );
}

function recallChart(daily) {
  if (!daily || daily.length === 0) return emptyNotice("No recall data.");
  const width = 560;
  const height = 160;
  const pad = { left: 36, right: 8, top: 12, bottom: 24 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const max = Math.max(1, ...daily.map((day) => day.recalls));
  const band = plotW / daily.length;
  const barW = Math.max(4, band - 6);
  return h(
    "figure",
    { class: "chart" },
    h("figcaption", null, `Recall requests per day (UTC), last ${daily.length} days`),
    s(
      "svg",
      { viewBox: `0 0 ${width} ${height}`, class: "bar-chart", role: "img", "aria-label": "Recall requests per day; the table below has the values" },
      s("line", { x1: String(pad.left), x2: String(pad.left + plotW), y1: String(pad.top + plotH), y2: String(pad.top + plotH), class: "axis-line" }),
      s("text", { x: String(pad.left - 6), y: String(pad.top + 8), class: "axis-label", "text-anchor": "end" }, String(max)),
      daily.map((day, i) => {
        const barH = (day.recalls / max) * plotH;
        const x = pad.left + i * band + (band - barW) / 2;
        return s(
          "g",
          { class: "bar" },
          s("rect", { x: x.toFixed(1), y: (pad.top + plotH - barH).toFixed(1), width: barW.toFixed(1), height: barH.toFixed(1), rx: "2", class: "bar-fill" }),
          s("rect", { x: (pad.left + i * band).toFixed(1), y: String(pad.top), width: band.toFixed(1), height: String(plotH), class: "hit-area" }, s("title", null, `${day.day}: ${day.recalls} recalls, ${day.zeroResults} without results`)),
          i % 2 === daily.length % 2 ? null : s("text", { x: (x + barW / 2).toFixed(1), y: String(height - 6), class: "axis-label", "text-anchor": "middle" }, day.day.slice(5))
        );
      })
    )
  );
}

function runTable(runs, kind) {
  if (!runs || runs.length === 0) return emptyNotice(kind === "golden" ? "No golden runs yet." : "No graded real-query runs yet.");
  const metricColumns =
    kind === "golden"
      ? [
          { label: "n", cell: (run) => String(run.metrics?.n ?? run.queryCount) },
          { label: "recall@1", cell: (run) => fmt(run.metrics?.recallAt?.["1"]) },
          { label: "recall@5", cell: (run) => fmt(run.metrics?.recallAt?.["5"]) },
          { label: "recall@10", cell: (run) => fmt(run.metrics?.recallAt?.["10"]) },
          { label: "MRR", cell: (run) => fmt(run.metrics?.mrr) }
        ]
      : [
          { label: "n", cell: (run) => String(run.metrics?.n ?? run.queryCount) },
          { label: "precision@5", cell: (run) => fmt(run.metrics?.precisionAt5) },
          { label: "nDCG@5", cell: (run) => fmt(run.metrics?.ndcgAt5) }
        ];
  return dataTable({
    caption: kind === "golden" ? "Golden runs" : "Real-query runs",
    columns: [
      { label: "Started", cell: (run) => time(run.startedAt) },
      { label: "Label", cell: (run) => run.label ?? "" },
      { label: "Transport", cell: (run) => run.transport },
      ...metricColumns
    ],
    rows: runs
  });
}

function fmt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(3) : "-";
}

export async function renderHealth(container, ctx) {
  mount(container, h("section", { class: "panel" }, h("h1", null, "Health"), loading()));
  let data;
  try {
    data = await apiGet("/api/v1/admin/health");
  } catch (error) {
    if (error?.status === 401) throw error;
    if (ctx.isCurrent()) mount(container, h("section", { class: "panel" }, h("h1", null, "Health"), errorNotice(error)));
    return;
  }
  if (!ctx.isCurrent()) return;
  const c = data.counts;
  const e = data.embeddings;
  ctx.announce("Health loaded.");
  mount(
    container,
    h(
      "section",
      { class: "panel", "aria-labelledby": "health-title" },
      h("h1", { id: "health-title" }, "Health"),
      h(
        "p",
        { class: "badges" },
        badge(`schema ${data.schemaMigration.latestApplied ?? "unknown"}`, data.schemaMigration.ready ? "ok" : "danger"),
        badge(data.writesEnabled ? "remote writes enabled" : "remote writes disabled", data.writesEnabled ? "" : "muted"),
        badge(`embeddings: ${e.provider}${e.explicit ? "" : " (implicit)"}`, e.provider === "disabled" ? "warn" : "")
      ),
      h(
        "div",
        { class: "tiles" },
        tile("Active events", c.activeEvents),
        tile("Current versions", c.headEvents),
        tile("Archived events", c.archivedEvents),
        tile("Sources", c.sources),
        tile("Edges", c.edges),
        tile("Entities", c.entities, c.unlinkedProjectEvents > 0 ? `${formatCount(c.unlinkedProjectEvents)} project events not linked yet` : null),
        tile("Files", c.blobs, c.pendingExtractions > 0 ? `${formatCount(c.pendingExtractions)} awaiting extraction` : null),
        tile("Core memory rows", c.coreMemoryRows),
        tile("Duplicate groups", data.duplicates.groups, null, data.duplicates.groups > 0 ? "warn" : null)
      )
    ),
    h(
      "section",
      { class: "panel", "aria-labelledby": "emb-title" },
      sectionTitle("Embeddings", "emb-title"),
      h("p", { class: "muted" }, `Model ${e.model}; ${formatCount(e.chunks)} chunks stored.`),
      coverageMeter(e.embeddedEvents, e.eventsWithoutEmbeddings),
      h("div", { class: "tiles" }, tile("Without embeddings", e.eventsWithoutEmbeddings, null, e.eventsWithoutEmbeddings > 0 ? "warn" : null), tile("Failed jobs (retrying)", e.jobsFailed, null, e.jobsFailed > 0 ? "warn" : null), tile("Dead jobs", e.jobsDead, "no more automatic retries", e.jobsDead > 0 ? "danger" : null)),
      data.writesEnabled ? backfillControls() : null,
      h("h3", null, "Failed embeddings"),
      e.failedJobs.length === 0
        ? emptyNotice("No failed embedding jobs.")
        : dataTable({
            caption: "Failed embedding jobs (first 50)",
            columns: [
              { label: "Object", cell: (job) => (job.objectType === "event" ? h("a", { href: eventHref(job.objectId) }, truncate(job.title ?? job.objectId, 100)) : h("span", { class: "mono" }, `${job.objectType}:${truncate(job.objectId, 16)}`)) },
              { label: "Status", cell: (job) => badge(job.status, job.status === "dead" ? "danger" : "warn") },
              { label: "Attempts", cell: (job) => String(job.attempts) },
              { label: "Last error", cell: (job) => truncate(job.lastError ?? "", 160) },
              { label: "Next attempt", cell: (job) => (job.status === "dead" ? "-" : time(job.nextAttemptAt)) }
            ],
            rows: e.failedJobs
          }),
      h("h3", null, "Events without embeddings"),
      data.eventsWithoutEmbeddings.length === 0
        ? emptyNotice("Every eligible event has an embedding.")
        : dataTable({
            caption: "Events without embeddings (newest 50)",
            columns: [
              { label: "Occurred", cell: (row) => time(row.occurredAt) },
              { label: "Title", cell: (row) => h("a", { href: eventHref(row.id) }, truncate(row.title, 120)) },
              { label: "Type", cell: (row) => row.type },
              { label: "Sensitivity", cell: (row) => row.sensitivity }
            ],
            rows: data.eventsWithoutEmbeddings
          })
    ),
    h(
      "section",
      { class: "panel", "aria-labelledby": "eval-title" },
      sectionTitle("Recall evaluation", "eval-title"),
      evalChart(data.evaluation.golden),
      runTable(data.evaluation.golden, "golden"),
      h("h3", null, "Graded real queries"),
      runTable(data.evaluation.real, "real")
    ),
    h(
      "section",
      { class: "panel", "aria-labelledby": "recall-title" },
      sectionTitle("Recall volume", "recall-title"),
      h("div", { class: "tiles" }, tile("Recalls, last 7 days", data.recall.hits7d), tile("Without results, last 7 days", data.recall.zeroResultQueries7d, null, data.recall.zeroResultQueries7d > 0 ? "warn" : null)),
      recallChart(data.recall.daily),
      dataTable({
        caption: "Recall requests per day",
        columns: [
          { label: "Day (UTC)", cell: (day) => day.day },
          { label: "Recalls", cell: (day) => formatCount(day.recalls) },
          { label: "Without results", cell: (day) => formatCount(day.zeroResults) }
        ],
        rows: [...(data.recall.daily ?? [])].reverse()
      }),
      h("p", { class: "muted" }, "Dashboard searches and evaluation runs are not counted.")
    )
  );
}

/** "Run embedding backfill" and "Retry dead jobs" (POST /api/v1/admin/embeddings/backfill). */
function backfillControls() {
  const status = statusLine();
  const run = (retryDead) => async (event) => {
    const button = event.currentTarget;
    const action = retryDead ? "embeddings-retry-dead" : "embeddings-backfill";
    if (!(await requireWriteAccess(action))) return;
    await runWrite(button, status, () => apiWrite("POST", "/api/v1/admin/embeddings/backfill", { limit: 100, retryDead }, action), (r) => {
      const sweep = r.result ?? {};
      if (sweep.skipped) return `Skipped: ${sweep.skipped}.`;
      return `Attempted ${sweep.attempted ?? 0}, stored ${sweep.stored ?? 0}, failed ${sweep.failed ?? 0}${sweep.resetDead !== undefined ? `, ${sweep.resetDead} dead jobs reset` : ""}; ${sweep.remaining ?? "?"} remaining.`;
    });
  };
  return h(
    "div",
    { class: "form-actions" },
    h("button", { type: "button", class: "button", onclick: run(false) }, "Run embedding backfill (100)"),
    h("button", { type: "button", class: "button", onclick: run(true) }, "Retry dead jobs"),
    status
  );
}
