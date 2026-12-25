// Checkpoint events (improvement 4): a per-session state node holding goal, state, decisions,
// rejected approaches, open questions and next steps, linked to the project, the previous
// checkpoint and the events the session touched.
import type { CaptureEntityLink } from "./entities.js";
import { withTransaction } from "../db/client.js";
import type { ToolContext } from "./context.js";
import type { Queryable } from "./db-types.js";
import type { LifeEdge } from "./edges.js";
import { isOneSuccessorConflict, LifeArchiveRepository, mapCaptureError, type CaptureInput, type LifeArchiveEvent } from "./lifeArchive.js";
import { redactSecrets } from "./redact.js";
import type { RelatesToItem, SaveCheckpointInput } from "./schemas.js";

export const CHECKPOINT_BODY_MAX = 20_000;
const TRUNCATED = "\n[truncated]";

export type CheckpointContent = Pick<SaveCheckpointInput, "goal" | "state" | "decisions" | "rejected" | "openQuestions" | "nextSteps">;

export type SaveCheckpointOptions = {
  /** What wrote the checkpoint (mcp, cli, PreCompact, SessionEnd, ...); stored as metadata.trigger. */
  trigger?: string;
  /** Pass goal, state and list items through redactSecrets first (hooks and other unattended writers). */
  redact?: boolean;
  /** The caller already redacted the input (before cutting it to length); sets metadata.redacted. */
  redactedUpstream?: boolean;
};

export type SaveCheckpointResult = {
  event: LifeArchiveEvent;
  edges: LifeEdge[];
  /** Entity links of the checkpoint: the project entity (relation project), created on first use. */
  entities: CaptureEntityLink[];
  /** The same-session checkpoint this one superseded, if any. */
  supersededCheckpointId: string | null;
  /** The project's previous head checkpoint (superseded or followed), if any. */
  previousCheckpointId: string | null;
};

function section(heading: string, items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  return [`## ${heading}`, ...items.map((item) => `- ${item}`), ""];
}

/** Markdown body: Goal, State, Decisions, Tried and rejected, Open questions, Next steps (empty sections omitted, capped at 20000). */
export function renderCheckpointBody(input: CheckpointContent): string {
  const lines = [
    "## Goal",
    input.goal,
    "",
    "## State",
    input.state,
    "",
    ...section("Decisions", input.decisions),
    ...section("Tried and rejected", input.rejected),
    ...section("Open questions", input.openQuestions),
    ...section("Next steps", input.nextSteps)
  ];
  const body = lines.join("\n").trim();
  return body.length > CHECKPOINT_BODY_MAX ? `${body.slice(0, CHECKPOINT_BODY_MAX - TRUNCATED.length)}${TRUNCATED}` : body;
}

/** Applies redactSecrets to goal, state and every list item; `redacted` = anything changed. */
export function redactCheckpointInput(input: SaveCheckpointInput): { input: SaveCheckpointInput; redacted: boolean } {
  let redacted = false;
  const clean = (text: string) => {
    const result = redactSecrets(text);
    if (result.redacted) redacted = true;
    return result.text;
  };
  const cleanList = (items: string[] | undefined) => items?.map(clean);
  const out: SaveCheckpointInput = {
    ...input,
    goal: clean(input.goal),
    state: clean(input.state),
    decisions: cleanList(input.decisions),
    rejected: cleanList(input.rejected),
    openQuestions: cleanList(input.openQuestions),
    nextSteps: cleanList(input.nextSteps)
  };
  return { input: out, redacted };
}

export function checkpointTitle(project: string, goal: string): string {
  return `Checkpoint: ${project.slice(0, 200)} - ${goal.slice(0, 80)}`;
}

export function checkpointSummary(goal: string, nextSteps?: readonly string[]): string {
  const next = nextSteps?.[0];
  return `Goal: ${goal.slice(0, 300)}${next ? ` Next: ${next.slice(0, 300)}` : ""}`;
}

/**
 * Writes one checkpoint in one transaction: supersedes the same session's head checkpoint for the
 * project, otherwise `follows` the project's newest head checkpoint; `touches` each touched id and
 * `part_of` the project's newest head 'project' event. A concurrent checkpoint that superseded
 * the same predecessor first (one-successor 23505) gets exactly ONE retry in a new transaction,
 * which re-reads the head. Other errors are mapped after the rollback (unknown touched id ->
 * ArchiveNotFoundError).
 */
export async function saveCheckpoint(
  rawInput: SaveCheckpointInput,
  ctx?: ToolContext,
  opts: SaveCheckpointOptions = {}
): Promise<SaveCheckpointResult> {
  const repo = new LifeArchiveRepository();
  const project = rawInput.project.trim();
  let input = { ...rawInput, project };
  let redacted = opts.redactedUpstream === true;
  if (opts.redact) {
    const result = redactCheckpointInput(input);
    input = result.input;
    redacted = redacted || result.redacted;
  }
  const sessionId = input.sessionId?.trim() || undefined;

  let lastCapture: CaptureInput | undefined;
  const attempt = async (db: Queryable): Promise<SaveCheckpointResult> => {
    const sameSession = sessionId ? await repo.latestCheckpoint(db, project, { sessionId }) : null;
    const latest = sameSession ?? (await repo.latestCheckpoint(db, project));
    const [projectEvent] = await repo.latestByType(db, project, ["project"], 1);

    const relatesTo: RelatesToItem[] = [];
    if (!sameSession && latest) relatesTo.push({ id: latest.id, relation: "follows" });
    for (const id of new Set(input.touched ?? [])) relatesTo.push({ id, relation: "touches" });
    if (projectEvent) relatesTo.push({ id: projectEvent.id, relation: "part_of" });

    const checkpoint = {
      goal: input.goal,
      state: input.state,
      decisions: input.decisions ?? [],
      rejected: input.rejected ?? [],
      openQuestions: input.openQuestions ?? [],
      nextSteps: input.nextSteps ?? [],
      touched: input.touched ?? []
    };
    const capture: CaptureInput = {
      type: "checkpoint",
      sensitivity: input.sensitivity,
      title: checkpointTitle(project, input.goal),
      summary: checkpointSummary(input.goal, input.nextSteps),
      body: renderCheckpointBody(input),
      confidence: "agent_inferred",
      createdByProfile: input.createdByProfile,
      sessionId,
      platform: input.platform,
      sourceKind: "checkpoint",
      project,
      metadata: { checkpoint, trigger: opts.trigger ?? "mcp", ...(redacted ? { redacted: true } : {}) },
      relates_to: relatesTo,
      supersedes: sameSession?.id,
      // A checkpoint is a per-session state node: it is NEVER content-deduplicated.
      onDuplicate: "allow"
    };
    lastCapture = capture;
    const { event, edges, entities } = await repo.captureInTransaction(db, capture, ctx);
    return {
      event,
      edges,
      entities,
      supersededCheckpointId: sameSession?.id ?? null,
      previousCheckpointId: latest?.id ?? null
    };
  };

  try {
    return await withTransaction(attempt);
  } catch (error) {
    if (!isOneSuccessorConflict(error)) throw await mapCaptureError(error, lastCapture ?? {});
  }
  // The same-session predecessor was superseded concurrently: one retry re-reads the new head.
  try {
    return await withTransaction(attempt);
  } catch (error) {
    throw await mapCaptureError(error, lastCapture ?? {});
  }
}
