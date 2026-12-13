// Token-budgeted, layered context pack (improvement 6, plus the resume traversal of item 2).
// Layers, each with a share of the budget (unused share rolls forward to the next layer):
//   1. Core memory (20%)      - the always-loaded profile, inside its "stored notes" frame
//   2. Project state (30%)    - latest snapshot, latest checkpoint, latest ticket and the resume
//                               trail: a depth-2 walk over the edges starting at them
//   3. Relevant records (35%) - fused recall: decisions first, then other records (only events
//                               linked to `entity` when that filter is given)
//   4. Recent events (rest)   - newest events not shown above
// Every record line carries its id so the model can drill down with get_event.
import { query } from "../db/client.js";
import type { ToolContext } from "./context.js";
import { CoreMemoryRepository, loadCoreMemoryState, type ProjectSnapshot } from "./coreMemory.js";
import type { Queryable } from "./db-types.js";
import { EdgeRepository, type Neighborhood } from "./edges.js";
import { addSemanticQuery, safeErrorText } from "./embeddingPipeline.js";
import { resolveEntityFilter, type EntityFilter } from "./entities.js";
import { LifeArchiveRepository, type LifeArchiveEvent, type LifeArchiveEventSummary, type RecallOptions, type RecallResult } from "./lifeArchive.js";
import { CONTEXT_PACK_DEFAULT_TOKEN_BUDGET, parseContextPackArgs, type ContextPackArgs } from "./schemas.js";

/** Budget shares of the layers; the last layer takes whatever is left. */
export const CONTEXT_PACK_SHARES = { coreMemory: 0.2, projectState: 0.3, relevant: 0.35, recent: 0.15 } as const;
/** Relevant records recalled by layer 3 unless `limit` is given. */
export const CONTEXT_PACK_RECALL_LIMIT = 12;
/** Recent events read by layer 4 (before removing ids shown above). */
export const CONTEXT_PACK_RECENT_LIMIT = 10;
/** Resume traversal: BFS depth and node cap. */
export const RESUME_TRAVERSAL_DEPTH = 2;
export const RESUME_TRAVERSAL_LIMIT = 40;

const MORE_RECORDS = (n: number) => `(+${n} more - narrow the query or call get_event)`;
const MORE_CORE = (n: number) => `(+${n} more - call core_memory for the full text)`;

/** Raw token estimate (not rounded): ASCII characters count 1/4, others 1/1.5. */
function rawTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii += 1;
    else other += 1;
  }
  return ascii / 4 + other / 1.5;
}

/** Token estimate: ceil(ascii / 4 + nonAscii / 1.5). Korean text costs far more per character than English. */
export function estimateTokens(text: string): number {
  return Math.ceil(rawTokens(text));
}

function oneLine(text: string | null | undefined, max: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 3)).join("")}...` : flat;
}

function isoDate(value: Date | string | null | undefined): string {
  if (!value) return "unknown";
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString().slice(0, 10);
}

/** Cuts text so that its estimate stays within `tokens` (adds "..."). */
function cutToTokens(text: string, tokens: number): string {
  if (rawTokens(text) <= tokens) return text;
  let used = 0;
  let out = "";
  for (const char of text) {
    const cost = (char.codePointAt(0) ?? 0) < 128 ? 0.25 : 1 / 1.5;
    if (used + cost + 0.75 > tokens) break;
    used += cost;
    out += char;
  }
  return `${out.trimEnd()}...`;
}

type Fitted = { lines: string[]; used: number; omitted: number; shown: number };

/**
 * Keeps items (each may span lines) in order while they fit in `allowance` tokens, reserving room
 * for the "+N more" line. With `partial`, the first item that does not fit is cut to the room
 * left (when that is at least 20 tokens). Empty items cost one newline and are not counted.
 */
function fitItems(items: readonly string[], allowance: number, more: (n: number) => string, partial = false): Fitted {
  const lines: string[] = [];
  let used = 0;
  let index = 0;
  const countable = (from: number) => items.slice(from).filter((item) => item.trim()).length;
  for (; index < items.length; index += 1) {
    const item = items[index]!;
    const cost = rawTokens(`${item}\n`);
    const left = countable(index + 1);
    const reserve = left > 0 ? rawTokens(`${more(left)}\n`) : 0;
    if (used + cost + reserve <= allowance) {
      lines.push(item);
      used += cost;
      continue;
    }
    // Never cut the first item (core memory: the frame line).
    if (partial && index > 0 && item.trim()) {
      const room = allowance - used - rawTokens(`${more(left)}\n`) - 0.25;
      if (room >= 20) {
        const cut = cutToTokens(item, room);
        lines.push(cut);
        used += rawTokens(`${cut}\n`);
        index += 1;
      }
    }
    break;
  }
  const omitted = countable(index);
  if (omitted > 0) {
    const line = more(omitted);
    lines.push(line);
    used += rawTokens(`${line}\n`);
  }
  return { lines, used, omitted, shown: index };
}

type Layer = { text: string; used: number };

/** A heading plus fitted items; empty (nothing rendered, nothing used) when no item fits. */
function renderLayer(heading: string, items: readonly string[], allowance: number, more: (n: number) => string, partial = false): Layer & { shown: number } {
  if (items.length === 0) return { text: "", used: 0, shown: 0 };
  const headingCost = rawTokens(`${heading}\n\n`);
  const fitted = fitItems(items, allowance - headingCost, more, partial);
  if (fitted.shown === 0) {
    // Not even one item fits: keep only the pointer when there is room for it.
    if (headingCost + fitted.used <= allowance && allowance > 0) {
      return { text: `${heading}\n${fitted.lines.join("\n")}`, used: headingCost + fitted.used, shown: 0 };
    }
    return { text: "", used: 0, shown: 0 };
  }
  return { text: `${heading}\n${fitted.lines.join("\n")}`, used: headingCost + fitted.used, shown: fitted.shown };
}

function recordLine(event: Pick<LifeArchiveEventSummary, "id" | "occurredAt" | "type" | "confidence" | "title" | "summary" | "supersededBy">): string {
  const summary = oneLine(event.summary, 240);
  const superseded = event.supersededBy ? ` (superseded by ${event.supersededBy})` : "";
  return `- [${event.id}] ${isoDate(event.occurredAt)} ${event.type}/${event.confidence}: ${oneLine(event.title, 200)}${summary ? ` - ${summary}` : ""}${superseded}`;
}

/** The project shared by at least half of the hits (case-insensitive), or undefined. */
export function inferProject(results: readonly RecallResult[]): string | undefined {
  if (results.length === 0) return undefined;
  const counts = new Map<string, { name: string; count: number }>();
  for (const item of results) {
    const name = item.event.project?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const entry = counts.get(key) ?? { name, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  let best: { name: string; count: number } | undefined;
  for (const entry of counts.values()) if (!best || entry.count > best.count) best = entry;
  return best && best.count * 2 >= results.length ? best.name : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
}

/** The checkpoint block, read from the FULL metadata.checkpoint (goal, state, open questions, next steps). */
export function checkpointBlock(checkpoint: LifeArchiveEvent): string {
  const data = asRecord(checkpoint.metadata.checkpoint);
  const goal = typeof data.goal === "string" ? data.goal : "";
  const state = typeof data.state === "string" ? data.state : "";
  const lines = [`### Latest checkpoint`, `- [${checkpoint.id}] ${isoDate(checkpoint.occurredAt)} checkpoint: ${oneLine(checkpoint.title, 200)}`];
  if (goal) lines.push(`  - Goal: ${oneLine(goal, 400)}`);
  if (state) lines.push(`  - State: ${oneLine(state, 600)}`);
  if (!goal && !state && checkpoint.summary) lines.push(`  - Summary: ${oneLine(checkpoint.summary, 400)}`);
  const open = stringList(data.openQuestions);
  if (open.length > 0) lines.push(`  - Open questions: ${open.map((item) => oneLine(item, 200)).join("; ")}`);
  const next = stringList(data.nextSteps);
  if (next.length > 0) lines.push(`  - Next steps: ${next.map((item, index) => `${index + 1}. ${oneLine(item, 200)}`).join(" ")}`);
  return lines.join("\n");
}

function snapshotBlock(snapshot: ProjectSnapshot): string {
  return `### Snapshot\n- ${oneLine(snapshot.title, 200)} [${snapshot.status}, updated ${isoDate(snapshot.createdAt)}]: ${oneLine(snapshot.summary, 600)}`;
}

type TrailNode = { id: string; type: string; title: string; occurredAt: Date | string };

/**
 * Resume trail lines from a neighbourhood: one line per reached event (not a start event),
 * `- [id] <date> <type>: <title> (<relation> <other id>)` for an outgoing edge of the listed
 * event, `(<relation> from <other id>)` for an incoming one; grouped by relation.
 */
export function trailItems(
  neighborhood: Neighborhood,
  startIds: readonly string[],
  nodes: ReadonlyMap<string, TrailNode>,
  headOf: (id: string) => string = (id) => id
): { items: string[]; ids: string[] } {
  const starts = new Set(startIds);
  const listed = new Set<string>();
  const groups = new Map<string, Array<{ id: string; line: string }>>();
  for (const edge of neighborhood.edges) {
    if (edge.relation === "supersedes") continue;
    const from = headOf(edge.fromId);
    const to = headOf(edge.toId);
    for (const [nodeId, otherId, outgoing] of [
      [to, from, false],
      [from, to, true]
    ] as const) {
      if (starts.has(nodeId) || listed.has(nodeId) || nodeId === otherId) continue;
      const node = nodes.get(nodeId);
      if (!node) continue;
      listed.add(nodeId);
      const link = outgoing ? `(${edge.relation} ${otherId})` : `(${edge.relation} from ${otherId})`;
      const group = groups.get(edge.relation) ?? [];
      group.push({ id: nodeId, line: `- [${nodeId}] ${isoDate(node.occurredAt)} ${node.type}: ${oneLine(node.title, 200)} ${link}` });
      groups.set(edge.relation, group);
    }
  }
  const items: string[] = [];
  const ids: string[] = [];
  let first = true;
  for (const [relation, group] of groups) {
    group.forEach((entry, index) => {
      const prefix = [
        ...(first ? ["### Resume trail (edges from the latest checkpoint and ticket)"] : []),
        ...(index === 0 ? [`**${relation}**`] : [])
      ];
      first = false;
      items.push([...prefix, entry.line].join("\n"));
      ids.push(entry.id);
    });
  }
  return { items, ids };
}

const pool: Queryable = { query: (text, params) => query(text, params) };

function warn(event: string, error: unknown): void {
  console.warn(JSON.stringify({ event, error: safeErrorText(error) }));
}

type ProjectState = { items: string[]; itemIds: string[][] };

/** Layer 2 data: snapshot, latest checkpoint, latest ticket and the resume trail. Fails soft. */
async function loadProjectState(repo: LifeArchiveRepository, project: string): Promise<ProjectState> {
  const items: string[] = [];
  const itemIds: string[][] = [];
  try {
    const snapshot = await new CoreMemoryRepository().getSnapshot(project);
    if (snapshot) {
      items.push(snapshotBlock(snapshot));
      itemIds.push([]);
    }
  } catch (error) {
    warn("context_pack_snapshot_unavailable", error);
  }
  try {
    const checkpoint = await repo.latestCheckpoint(pool, project);
    const [ticket] = await repo.latestByType(pool, project, ["ticket"], 1);
    if (checkpoint) {
      items.push(checkpointBlock(checkpoint));
      itemIds.push([checkpoint.id]);
    }
    if (ticket && ticket.id !== checkpoint?.id) {
      items.push(`### Latest ticket\n${recordLine({ ...ticket, summary: ticket.summary || ticket.body })}`);
      itemIds.push([ticket.id]);
    }
    const startIds = [checkpoint?.id, ticket?.id].filter((id): id is string => Boolean(id));
    if (startIds.length > 0) {
      const edges = new EdgeRepository();
      const neighborhood = await edges.neighborhood(pool, startIds, { depth: RESUME_TRAVERSAL_DEPTH, limit: RESUME_TRAVERSAL_LIMIT });
      const nodeIds = neighborhood.nodes.map((node) => node.id).filter((id) => !startIds.includes(id));
      // Edges keep their real endpoints (possibly older versions); map those to the reported heads.
      const known = new Set([...nodeIds, ...startIds]);
      const unknownEnds = [
        ...new Set(neighborhood.edges.flatMap((edge) => [edge.fromId, edge.toId]).filter((id) => !known.has(id)))
      ];
      const heads = unknownEnds.length > 0 ? await edges.headsOf(pool, unknownEnds) : new Map<string, string>();
      // An archived (removed) event is a dead end: drop every edge touching one, then keep only
      // what is still reachable from the start events, so neither the removed event's id nor a
      // neighbour reached only through it appears in the trail.
      const allEnds = [...new Set(neighborhood.edges.flatMap((edge) => [edge.fromId, edge.toId]))];
      const archived = new Set<string>();
      if (allEnds.length > 0) {
        const gone = await pool.query(`select id from life_events where id = any($1::text[]) and archived_at is not null`, [allEnds]);
        for (const row of gone.rows as Array<Record<string, unknown>>) archived.add(String(row.id));
      }
      const headOf = (id: string) => heads.get(id) ?? id;
      const liveEdges = neighborhood.edges.filter((edge) => !archived.has(edge.fromId) && !archived.has(edge.toId));
      const reached = new Set<string>(startIds);
      for (let grew = true; grew; ) {
        grew = false;
        for (const edge of liveEdges) {
          const [a, b] = [headOf(edge.fromId), headOf(edge.toId)];
          if (reached.has(a) !== reached.has(b)) {
            reached.add(a);
            reached.add(b);
            grew = true;
          }
        }
      }
      const live = { ...neighborhood, edges: liveEdges.filter((edge) => reached.has(headOf(edge.fromId))) };
      const nodes = new Map<string, TrailNode>();
      if (nodeIds.length > 0) {
        // Hydrate and drop archived or unknown nodes.
        const result = await pool.query(
          `select id, type, title, occurred_at from life_events where id = any($1::text[]) and archived_at is null`,
          [nodeIds.filter((id) => reached.has(id))]
        );
        for (const row of result.rows as Array<Record<string, unknown>>) {
          nodes.set(String(row.id), { id: String(row.id), type: String(row.type), title: String(row.title), occurredAt: row.occurred_at as Date });
        }
      }
      const trail = trailItems(live, startIds, nodes, headOf);
      trail.items.forEach((item, index) => {
        items.push(item);
        itemIds.push([trail.ids[index]!]);
      });
    }
  } catch (error) {
    warn("context_pack_project_state_unavailable", error);
  }
  return { items, itemIds };
}

/** Core memory markdown (heading level 3, uncut: the pack fits it to its share). Fails soft. */
async function loadCoreMarkdown(project: string | undefined): Promise<string | null> {
  try {
    return (await loadCoreMemoryState(new CoreMemoryRepository(), project, { headingLevel: 3, maxChars: 200_000 })).markdown;
  } catch (error) {
    warn("core_memory_unavailable", error);
    return null;
  }
}

/** Splits the pack budget into per-layer allowances with roll-forward of unused tokens. */
class Budget {
  private carry = 0;
  constructor(private readonly available: number) {}
  allowance(share: number): number {
    return Math.max(0, this.available * share + this.carry);
  }
  spend(share: number, used: number): void {
    this.carry = Math.max(0, this.available * share + this.carry - used);
  }
}

/**
 * Builds the Markdown context pack. Arguments are validated with parseContextPackArgs
 * (tokenBudget 500..20000, default 4000; alias token_budget). Only layer 3 (recall) writes
 * life_recall_hits.
 */
export async function buildContextPack(argsInput: unknown, _ctx?: ToolContext): Promise<string> {
  const args: ContextPackArgs = parseContextPackArgs(argsInput);
  const budget = args.tokenBudget ?? CONTEXT_PACK_DEFAULT_TOKEN_BUDGET;
  const repo = new LifeArchiveRepository();
  const includeHistory = args.include_history === true;
  const explicitProject = args.project?.trim() || undefined;

  // Entity filter (layers 3 and 4): resolved to canonical + merged ids; unknown -> no records.
  const entityFilter: EntityFilter | undefined = args.entity ? await resolveEntityFilter(pool, args.entity) : undefined;

  // Layer 3 data first: project inference needs the top hits.
  const recallOptions: RecallOptions = {
    tool: "context_pack",
    limit: args.limit ?? CONTEXT_PACK_RECALL_LIMIT,
    eventType: args.type?.trim() || undefined,
    sensitivity: args.sensitivity?.trim() || undefined,
    project: explicitProject,
    sessionId: args.sessionId?.trim() || undefined,
    includeHistory,
    ...(entityFilter ? { entityIds: entityFilter.entityIds, entityName: entityFilter.name } : {})
  };
  const semantic: { status: string; options: RecallOptions } =
    entityFilter && !entityFilter.resolved ? { status: "skipped", options: recallOptions } : await addSemanticQuery(args.query, recallOptions);
  const results = entityFilter && !entityFilter.resolved ? [] : await repo.recall(args.query, semantic.options);
  const inferred = explicitProject ? undefined : inferProject(results);
  const project = explicitProject ?? inferred;

  const header = `# Life Archive Context Pack: ${args.query}`;
  const entityNote = entityFilter
    ? entityFilter.resolved
      ? `Entity filter: ${oneLine(entityFilter.entities.map((entity) => `${entity.name} (${entity.type})`).join(", "), 200)}. `
      : `Entity filter: no entity named "${oneLine(entityFilter.name, 100)}" (call entity_context for close names). `
    : "";
  const footerFor = (tokens: number) =>
    `${entityNote}Semantic recall: ${semantic.status}. Token estimate: ${tokens}/${budget}. Use get_event(id) for full detail.`;
  const reserved = rawTokens(`${header}\n\n`) + rawTokens(`\n${footerFor(budget)}`);
  const plan = new Budget(Math.max(0, budget - reserved));
  const sections: string[] = [header];
  const shown = new Set<string>();

  // 1. Core memory.
  const core = await loadCoreMarkdown(project);
  {
    const layer = core
      ? renderLayer("## Core Memory", core.split("\n"), plan.allowance(CONTEXT_PACK_SHARES.coreMemory), MORE_CORE, true)
      : { text: "", used: 0, shown: 0 };
    if (layer.text) sections.push(layer.text);
    plan.spend(CONTEXT_PACK_SHARES.coreMemory, layer.used);
  }

  // 2. Project state (only when a project is known).
  {
    let used = 0;
    if (project) {
      const state = await loadProjectState(repo, project);
      const heading = `## Project State: ${oneLine(project, 200)}${inferred ? " (inferred from the top results)" : ""}`;
      const layer = renderLayer(heading, state.items, plan.allowance(CONTEXT_PACK_SHARES.projectState), MORE_RECORDS);
      if (layer.text) sections.push(layer.text);
      for (const ids of state.itemIds.slice(0, layer.shown)) for (const id of ids) shown.add(id);
      used = layer.used;
    }
    plan.spend(CONTEXT_PACK_SHARES.projectState, used);
  }

  // 3. Relevant records: decisions first, then the rest; nothing already shown in layer 2.
  {
    const fresh = results.filter((item) => !shown.has(item.event.id));
    const decisions = fresh.filter((item) => item.event.type === "decision");
    const others = fresh.filter((item) => item.event.type !== "decision");
    const ordered = [...decisions, ...others];
    const items = [
      ...decisions.map((item, index) => `${index === 0 ? "### Relevant decisions\n" : ""}${recordLine(item.event)}`),
      ...others.map((item, index) => `${index === 0 ? "### Other relevant records\n" : ""}${recordLine(item.event)}`)
    ];
    const layer = renderLayer("## Relevant Records", items, plan.allowance(CONTEXT_PACK_SHARES.relevant), MORE_RECORDS);
    if (layer.text) sections.push(layer.text);
    for (const item of ordered.slice(0, layer.shown)) shown.add(item.event.id);
    plan.spend(CONTEXT_PACK_SHARES.relevant, layer.used);
  }

  // 4. Recent events not shown above, under the same explicit filters as layer 3 (entity, project,
  // type, sensitivity): an entity-scoped pack is not padded with unrelated events. An entity name
  // that resolves to nothing leaves the layer empty.
  {
    const recent =
      entityFilter && !entityFilter.resolved
        ? []
        : (
            await repo.recent(CONTEXT_PACK_RECENT_LIMIT, {
              includeHistory,
              filters: {
                eventType: recallOptions.eventType,
                sensitivity: recallOptions.sensitivity,
                project: explicitProject,
                entityIds: recallOptions.entityIds
              }
            })
          ).filter((event) => !shown.has(event.id));
    const items = recent.map(
      (event) => `- [${event.id}] ${isoDate(event.occurredAt)} ${event.type}: ${oneLine(event.title, 200)}`
    );
    const layer = renderLayer("## Recent Events", items, plan.allowance(CONTEXT_PACK_SHARES.recent), MORE_RECORDS);
    if (layer.text) sections.push(layer.text);
    plan.spend(CONTEXT_PACK_SHARES.recent, layer.used);
  }

  const body = sections.join("\n\n");
  // The footer counts itself: estimate with the final number's width.
  let total = estimateTokens(`${body}\n\n${footerFor(budget)}`);
  total = estimateTokens(`${body}\n\n${footerFor(total)}`);
  return `${body}\n\n${footerFor(total)}`;
}
