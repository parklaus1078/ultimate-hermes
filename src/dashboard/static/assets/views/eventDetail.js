// Event detail (#/events/<id>): metadata, full body, sources (download / image preview),
// edges in and out, the version chain, linked entities and the embedding state.
// Write actions (only when remote writes are enabled): Edit (creates a new version that
// supersedes this one; the original is kept), Confirm (agent_inferred -> human_confirmed, also a
// new version), Archive / Restore (with a reason), Add edge and Remove edge. The Edit and Add-edge
// forms are only shown once write access is present (write.js writeGate), so the step-up redirect
// never throws typed text away.

import { apiBytes, apiGet, apiWrite } from "../api.js";
import { EDGE_RELATIONS, EVENT_TYPES, SENSITIVITIES } from "../lib/values.js";
import { confirmDialog, loadWriteState, requireWriteAccess, runWrite, statusLine, writeGate, writesDisabledNotice } from "./write.js";
import { h, mount } from "../lib/dom.js";
import { formatBytes, safeFilename, safeHttpUrl, truncate } from "../lib/escape.js";
import { sniffImageType } from "../lib/sniff.js";
import { badge, definitionList, emptyNotice, errorNotice, eventHref, field, graphHref, loading, sectionTitle, select, sensitivityBadge, stateBadges, time } from "./common.js";

// Object URLs of the previous detail page, revoked on the next render.
let objectUrls = [];

function revokeObjectUrls() {
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls = [];
}

function isBlobPath(path) {
  return typeof path === "string" && /^\/api\/v1\/blobs\/[0-9a-f]{64}$/.test(path);
}

/** Downloads through fetch + bearer, always as application/octet-stream (never rendered). */
async function download(blob, button, status) {
  if (!isBlobPath(blob.downloadPath)) return;
  button.setAttribute("disabled", "");
  mount(status, "Downloading…");
  try {
    const bytes = await apiBytes(blob.downloadPath);
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const link = h("a", { href: url, download: safeFilename(blob.filename, blob.downloadPath.split("/").pop()), class: "sr-only" }, "download");
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    mount(status, `Downloaded ${formatBytes(bytes.byteLength)}.`);
  } catch (error) {
    mount(status, error?.message ?? "Download failed.");
  } finally {
    button.removeAttribute("disabled");
  }
}

/** Inline preview only when the first bytes are PNG / JPEG / WebP / GIF. */
async function preview(blob, button, target) {
  if (!isBlobPath(blob.downloadPath)) return;
  button.setAttribute("disabled", "");
  mount(target, "Loading preview…");
  try {
    const bytes = await apiBytes(blob.downloadPath);
    const type = sniffImageType(bytes.subarray(0, 16));
    if (!type) {
      mount(target, "No inline preview: the file is not a PNG, JPEG, WebP or GIF image. Use Download.");
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    objectUrls.push(url);
    mount(target, h("img", { src: url, alt: `Preview of ${blob.filename ?? "attached image"}`, class: "preview" }));
  } catch (error) {
    mount(target, error?.message ?? "Preview failed.");
  } finally {
    button.removeAttribute("disabled");
  }
}

function sourceItem(source, sourceText) {
  const link = safeHttpUrl(source.sourceUri);
  const blob = source.blob;
  const text = sourceText?.find((entry) => entry.sha256 === source.sha256);
  const status = h("span", { class: "muted", role: "status" });
  const previewTarget = h("div", { class: "preview-wrap" });
  const downloadButton = blob ? h("button", { type: "button", class: "button button-small" }, "Download") : null;
  const previewButton = blob ? h("button", { type: "button", class: "button button-small button-quiet" }, "Preview image") : null;
  downloadButton?.addEventListener("click", () => void download(blob, downloadButton, status));
  previewButton?.addEventListener("click", () => void preview(blob, previewButton, previewTarget));
  return h(
    "li",
    { class: "source" },
    h(
      "div",
      { class: "source-head" },
      badge(source.kind, "muted"),
      link
        ? h("a", { href: link, rel: "noopener noreferrer", target: "_blank", class: "source-uri" }, truncate(source.sourceUri, 160))
        : h("span", { class: "source-uri mono" }, truncate(source.sourceUri, 160))
    ),
    definitionList([
      ["Captured", time(source.capturedAt)],
      ["External id", source.externalId ?? null],
      ["sha256", source.sha256 ? h("span", { class: "mono" }, source.sha256) : null],
      ...(blob
        ? [
            ["File", `${blob.filename ?? "(no name)"} - ${blob.mime}, ${formatBytes(blob.byteSize)}`],
            [
              "Extraction",
              text
                ? `${text.extraction.status}${text.extraction.skipReason ? ` (${text.extraction.skipReason})` : ""}, ${text.extraction.extractor}, ${text.extraction.charCount} characters`
                : "unknown"
            ]
          ]
        : [])
    ]),
    blob ? h("div", { class: "source-actions" }, downloadButton, previewButton, status) : null,
    previewTarget
  );
}

function edgeList(title, edges, direction, actions) {
  if (!edges || edges.length === 0) return h("div", null, h("h3", null, title), emptyNotice("None."));
  return h(
    "div",
    null,
    h("h3", null, title),
    h(
      "ul",
      { class: "plain-list" },
      edges.map((edge) =>
        h(
          "li",
          null,
          badge(edge.relation, edge.relation === "supersedes" ? "muted" : ""),
          " ",
          direction === "out" ? "to " : "from ",
          h("a", { href: eventHref(edge.id) }, edge.title ? truncate(edge.title, 120) : edge.id),
          edge.type ? h("span", { class: "muted" }, ` (${edge.type})`) : null,
          edge.archived ? [" ", badge("archived", "danger")] : null,
          actions ? [" ", actions.removeEdgeButton(edge)] : null
        )
      )
    )
  );
}

function historyTimeline(history, currentId) {
  if (!history || history.length <= 1) return emptyNotice("This event has no other versions.");
  return h(
    "ol",
    { class: "timeline" },
    history.map((entry, index) =>
      h(
        "li",
        { class: entry.id === currentId ? "timeline-item current" : "timeline-item", "aria-current": entry.id === currentId ? "step" : false },
        h("span", { class: "timeline-version" }, `v${index + 1}`),
        entry.id === currentId ? h("strong", null, truncate(entry.title, 120)) : h("a", { href: eventHref(entry.id) }, truncate(entry.title, 120)),
        " ",
        h("span", { class: "muted" }, entry.confidence),
        " ",
        time(entry.createdAt),
        entry.isHead ? [" ", badge("head", "ok")] : null,
        entry.archivedAt ? [" ", badge("archived", "danger")] : null
      )
    )
  );
}

function embeddingBlock(embedding) {
  if (!embedding) return emptyNotice("Unknown.");
  return definitionList([
    ["Model", embedding.model],
    ["Chunks", String(embedding.chunks)],
    ["Embedded", embedding.embeddedAt ? time(embedding.embeddedAt) : "not embedded"],
    [
      "Retry job",
      embedding.job
        ? `${embedding.job.status}, ${embedding.job.attempts} attempts${embedding.job.lastError ? ` - ${truncate(embedding.job.lastError, 200)}` : ""}`
        : "none"
    ]
  ]);
}

export async function renderEventDetail(container, id, ctx) {
  revokeObjectUrls();
  mount(container, h("section", { class: "panel" }, h("a", { href: "#/events", class: "back-link" }, "Back to events"), loading()));
  let data;
  try {
    data = await apiGet(`/api/v1/admin/events/${encodeURIComponent(id)}`);
  } catch (error) {
    if (error?.status === 401) throw error;
    if (!ctx.isCurrent()) return;
    mount(container, h("section", { class: "panel" }, h("a", { href: "#/events", class: "back-link" }, "Back to events"), errorNotice(error)));
    return;
  }
  if (!ctx.isCurrent()) return;
  const event = data.event;
  const project = event.project ?? (typeof event.metadata?.project === "string" ? event.metadata.project : null);
  let writeState = null;
  try {
    writeState = await loadWriteState();
  } catch {
    writeState = null;
  }
  if (!ctx.isCurrent()) return;
  const actions = writeState?.writesEnabled ? writeActions(container, id, data, ctx) : null;
  ctx.announce(`Event ${event.title}`);
  mount(
    container,
    h(
      "article",
      { class: "panel detail", "aria-labelledby": "detail-title" },
      h("a", { href: "#/events", class: "back-link" }, "Back to events"),
      h("h1", { id: "detail-title" }, event.title),
      h("p", { class: "badges" }, badge(event.type), sensitivityBadge(event.sensitivity), badge(event.confidence, event.confidence === "human_confirmed" ? "ok" : "muted"), stateBadges({ ...event, archived: data.archived, supersededBy: data.supersededBy })),
      data.supersededBy
        ? h("p", { class: "notice" }, "A newer version exists. ", h("a", { href: eventHref(data.headId) }, "Open the current version"))
        : null,
      actions ? actions.toolbar() : writeState && !writeState.writesEnabled ? writesDisabledNotice() : null,
      definitionList([
        ["Id", h("span", { class: "mono" }, event.id)],
        ["Occurred", time(event.occurredAt)],
        ["Captured", time(event.createdAt)],
        ["Project", project ? h("a", { href: graphHref(project) }, project) : null],
        ["Created by", event.createdByProfile],
        ["Platform", event.platform ?? null],
        ["Source kind", event.sourceKind],
        ["Session", event.sessionId ? h("span", { class: "mono" }, event.sessionId) : null],
        ["Archived", event.archivedAt ? time(event.archivedAt) : null]
      ]),
      event.summary ? [sectionTitle("Summary", "summary-title"), h("p", { class: "prewrap" }, event.summary)] : null,
      sectionTitle("Body", "body-title"),
      event.body ? h("pre", { class: "body-text" }, event.body) : emptyNotice("No body."),
      sectionTitle("Sources", "sources-title"),
      data.sources && data.sources.length > 0
        ? h("ul", { class: "plain-list sources" }, data.sources.map((source) => sourceItem(source, data.sourceText)))
        : emptyNotice("No sources."),
      sectionTitle("Edges", "edges-title"),
      h("div", { class: "two-col" }, edgeList("Outgoing", data.edges?.out, "out", actions), edgeList("Incoming", data.edges?.in, "in", actions)),
      actions ? actions.addEdgeForm() : null,
      sectionTitle("Version chain", "history-title"),
      historyTimeline(data.history, event.id),
      sectionTitle("Entities", "entities-title"),
      data.entities && data.entities.length > 0
        ? h("ul", { class: "chip-list" }, data.entities.map((entity) => h("li", null, badge(entity.relation, "muted"), " ", entity.name, h("span", { class: "muted" }, ` (${entity.type})`))))
        : emptyNotice("No linked entities."),
      sectionTitle("Embedding", "embedding-title"),
      embeddingBlock(data.embedding),
      h("details", { class: "raw" }, h("summary", null, "Metadata (JSON)"), h("pre", { class: "body-text" }, JSON.stringify(event.metadata ?? {}, null, 2)))
    )
  );
}

// ---------------------------------------------------------------------------------------------
// Write actions

function textInput(id, value, extra = {}) {
  return h("input", { type: "text", id, name: id, value: value ?? "", autocomplete: "off", ...extra });
}

function textArea(id, value, rows, maxlength) {
  const area = h("textarea", { id, name: id, rows: String(rows), maxlength: String(maxlength), class: "textarea" });
  area.value = value ?? "";
  return area;
}

/** Builds the write controls of one event detail page. */
function writeActions(container, id, data, ctx) {
  const event = data.event;
  const isHead = !data.supersededBy;
  const archived = Boolean(data.archived || event.archivedAt);
  const editable = isHead && !archived;
  const status = statusLine();
  const formSlot = h("div", { class: "write-form-slot" });
  const rerender = () => {
    if (ctx.isCurrent()) void renderEventDetail(container, id, ctx);
  };
  const openEvent = (newId) => {
    window.location.hash = eventHref(newId);
  };

  function editForm() {
    const project = typeof event.metadata?.project === "string" ? event.metadata.project : "";
    const { auth: _auth, ...metadataRest } = event.metadata ?? {};
    const inputs = {
      title: textInput("edit-title", event.title, { maxlength: "500", required: true }),
      summary: textArea("edit-summary", event.summary ?? "", 3, 4000),
      body: textArea("edit-body", event.body ?? "", 10, 20000),
      type: select("edit-type", EVENT_TYPES, event.type),
      sensitivity: select("edit-sensitivity", SENSITIVITIES, event.sensitivity),
      occurredAt: textInput("edit-occurred", new Date(event.occurredAt).toISOString()),
      project: textInput("edit-project", project, { maxlength: "200" }),
      metadata: textArea("edit-metadata", JSON.stringify(metadataRest, null, 2), 6, 20000)
    };
    const formStatus = statusLine();
    const save = h("button", { type: "button", class: "button button-primary" }, "Save as new version");
    save.addEventListener("click", async () => {
      const patch = {};
      const title = inputs.title.value.trim();
      if (title !== event.title) patch.title = title;
      if (inputs.summary.value !== (event.summary ?? "")) patch.summary = inputs.summary.value || null;
      if (inputs.body.value !== (event.body ?? "")) patch.body = inputs.body.value || null;
      if (inputs.type.value !== event.type) patch.type = inputs.type.value;
      if (inputs.sensitivity.value !== event.sensitivity) patch.sensitivity = inputs.sensitivity.value;
      const occurred = inputs.occurredAt.value.trim();
      if (occurred && new Date(occurred).getTime() !== new Date(event.occurredAt).getTime()) patch.occurredAt = occurred;
      if (inputs.project.value.trim() !== project) patch.project = inputs.project.value.trim() || null;
      let metadata;
      try {
        metadata = JSON.parse(inputs.metadata.value || "{}");
      } catch {
        mount(formStatus, h("span", { class: "notice notice-error", role: "alert" }, "Metadata must be a JSON object."));
        return;
      }
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        mount(formStatus, h("span", { class: "notice notice-error", role: "alert" }, "Metadata must be a JSON object."));
        return;
      }
      if (JSON.stringify(metadata) !== JSON.stringify(metadataRest)) patch.metadata = metadata;
      if (Object.keys(patch).length === 0) {
        mount(formStatus, "Nothing changed.");
        return;
      }
      if (!(await requireWriteAccess("event-edit", { unsaved: true }))) return;
      const result = await runWrite(save, formStatus, () => apiWrite("POST", `/api/v1/admin/events/${encodeURIComponent(id)}/edit`, patch, "event-edit"), "Saved.");
      if (result?.event?.id) openEvent(result.event.id);
    });
    const cancel = h("button", { type: "button", class: "button button-quiet", onclick: () => mount(formSlot) }, "Cancel");
    return h(
      "section",
      { class: "write-form", "aria-labelledby": "edit-title-h" },
      h("h3", { id: "edit-title-h" }, "Edit event"),
      h("p", { class: "muted" }, `Saving creates version ${(data.history?.length ?? 1) + 1} with a supersedes edge to this one; the original is kept unchanged.`),
      field("Title", inputs.title),
      field("Summary", inputs.summary),
      field("Body", inputs.body),
      h("div", { class: "filter-grid" }, field("Type", inputs.type), field("Sensitivity", inputs.sensitivity), field("Occurred at (ISO 8601)", inputs.occurredAt), field("Project", inputs.project)),
      field("Metadata (JSON object)", inputs.metadata, "metadata.auth is always set by the server."),
      h("div", { class: "form-actions" }, save, cancel, formStatus)
    );
  }

  function toolbar() {
    const buttons = [];
    if (editable) {
      const edit = h("button", { type: "button", class: "button" }, "Edit");
      const openEdit = () => mount(formSlot, writeGate("event-edit", editForm, { purpose: "Editing this event" }));
      edit.addEventListener("click", openEdit);
      // Back from the step-up that the Edit form asked for: open the form right away.
      if (ctx.pendingAction === "event-edit") openEdit();
      buttons.push(edit);
      if (event.confidence === "agent_inferred") {
        const confirm = h("button", { type: "button", class: "button" }, "Confirm as human_confirmed");
        confirm.addEventListener("click", async () => {
          if (!(await requireWriteAccess("event-confirm"))) return;
          const answer = await confirmDialog({
            title: "Confirm this event?",
            message: "This writes a new version with confidence human_confirmed that supersedes this one. The original stays in the version chain."
          });
          if (!answer.confirmed) return;
          const result = await runWrite(confirm, status, () => apiWrite("POST", `/api/v1/admin/events/${encodeURIComponent(id)}/confirm`, {}, "event-confirm"), (r) =>
            r.unchanged ? "Already human_confirmed." : "Confirmed."
          );
          if (result?.event?.id) openEvent(result.event.id);
        });
        buttons.push(confirm);
      }
    }
    if (!archived) {
      const archive = h("button", { type: "button", class: "button button-danger" }, "Archive");
      archive.addEventListener("click", async () => {
        if (!(await requireWriteAccess("event-archive"))) return;
        const answer = await confirmDialog({
          title: "Archive this event?",
          message: "Archiving hides the event from recall and deletes its derived embeddings. If it is the current version of a chain, the older versions stay hidden too: to fall back to an older version, remove its supersedes edge instead. Nothing is deleted from the archive; Restore brings it back.",
          confirmLabel: "Archive",
          danger: true,
          withReason: true
        });
        if (!answer.confirmed) return;
        const result = await runWrite(archive, status, () => apiWrite("POST", `/api/v1/admin/events/${encodeURIComponent(id)}/archive`, answer.reason ? { reason: answer.reason } : {}, "event-archive"), "Archived.");
        if (result) rerender();
      });
      buttons.push(archive);
    } else {
      const restore = h("button", { type: "button", class: "button" }, "Restore");
      restore.addEventListener("click", async () => {
        if (!(await requireWriteAccess("event-restore"))) return;
        const answer = await confirmDialog({ title: "Restore this event?", message: "The event returns to recall; its embeddings are rebuilt by the maintenance sweeper.", confirmLabel: "Restore", withReason: true });
        if (!answer.confirmed) return;
        const result = await runWrite(restore, status, () => apiWrite("POST", `/api/v1/admin/events/${encodeURIComponent(id)}/restore`, answer.reason ? { reason: answer.reason } : {}, "event-restore"), "Restored.");
        if (result) rerender();
      });
      buttons.push(restore);
    }
    if (!editable) {
      buttons.push(h("span", { class: "muted" }, archived ? "Archived events cannot be edited." : "Only the current version can be edited."));
    }
    return h("div", { class: "write-toolbar", role: "group", "aria-label": "Event actions" }, buttons, status, formSlot);
  }

  function removeEdgeButton(edge) {
    if (edge.archived || !edge.edgeId) return null;
    const button = h("button", { type: "button", class: "button button-small button-quiet", "aria-label": `Remove ${edge.relation} edge` }, "Remove");
    const edgeStatus = statusLine();
    button.addEventListener("click", async () => {
      if (!(await requireWriteAccess("edge-archive"))) return;
      const answer = await confirmDialog({
        title: "Remove this edge?",
        message:
          edge.relation === "supersedes"
            ? "The edge is archived, not deleted. Archiving a supersedes edge makes the older version a current version (head) again."
            : "The edge is archived, not deleted; it stays in the audit trail.",
        confirmLabel: "Remove edge",
        danger: true,
        withReason: true
      });
      if (!answer.confirmed) return;
      const result = await runWrite(button, edgeStatus, () => apiWrite("POST", `/api/v1/admin/edges/${encodeURIComponent(edge.edgeId)}/archive`, answer.reason ? { reason: answer.reason } : {}, "edge-archive"), "Removed.");
      if (result) rerender();
    });
    return h("span", null, button, " ", edgeStatus);
  }

  function addEdgeForm() {
    if (archived) return null;
    return h("div", { class: "write-form" }, h("h3", null, "Add edge"), writeGate("edge-add", addEdgeFields, { purpose: "Adding an edge" }));
  }

  function addEdgeFields() {
    const relation = select("edge-relation", EDGE_RELATIONS.filter((value) => value !== "supersedes"), "relates_to");
    const direction = select("edge-direction", [["out", "this event -> target"], ["in", "target -> this event"]], "out");
    const target = textInput("edge-target", "", { maxlength: "200", placeholder: "life_evt_..." });
    const edgeStatus = statusLine();
    const add = h("button", { type: "button", class: "button" }, "Add edge");
    add.addEventListener("click", async () => {
      const other = target.value.trim();
      if (!other) {
        mount(edgeStatus, "Enter the target event id.");
        return;
      }
      const body = direction.value === "out" ? { fromId: id, toId: other, relation: relation.value } : { fromId: other, toId: id, relation: relation.value };
      if (!(await requireWriteAccess("edge-add", { unsaved: true }))) return;
      const result = await runWrite(add, edgeStatus, () => apiWrite("POST", "/api/v1/admin/edges", body, "edge-add"), (r) => (r.unchanged ? "That edge already exists." : "Edge added."));
      if (result && !result.unchanged) rerender();
    });
    return h(
      "div",
      null,
      h("p", { class: "muted" }, "To make a new version, use Edit; supersedes edges are not added by hand here."),
      h("div", { class: "inline-form" }, field("Relation", relation), field("Direction", direction), field("Target event id", target), add, edgeStatus)
    );
  }

  return { toolbar, removeEdgeButton, addEdgeForm };
}
