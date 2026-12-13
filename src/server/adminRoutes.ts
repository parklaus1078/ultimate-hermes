// Admin API of the management dashboard (improvement 12). Every route runs behind adminGuards
// (Host/Origin allowlist, auth-failure limiter, Auth0 bearer with memory:read, request audit,
// memory:admin), validates its input with zod, answers `Cache-Control: no-store` and
// `{ ok: true, ... }`. Search text only ever travels in a POST body (never in a URL, so it never
// reaches a logged path).
// Write routes: EVERY non-GET admin route except the read-only searches (ADMIN_READ_ONLY_POSTS)
// is registered through adminWrite, which adds memory:write and HERMES_ALLOW_REMOTE_WRITES
// (adminWriteGuards), parses the body with zod and runs the action inside withAudit: one
// transaction, life_archive.actor / request_id set, the audit row written on the same client
// before the commit. pg errors are mapped after the rollback; post-commit work (embedding,
// extraction kick) runs after withAudit returns. Logic lives in src/remote/adminActions.ts.
import { randomUUID } from "node:crypto";
import type express from "express";
import { z } from "zod";
import { loadConfig } from "../config/env.js";
import { query, requiredSchemaMigration } from "../db/client.js";
import {
  adminEntitySearchSchema,
  adminEventsQuerySchema,
  adminFacets,
  adminGraph,
  adminGraphQuerySchema,
  adminHealth,
  adminSearchBodySchema,
  eventEmbeddingState,
  eventFilterOptions,
  listAdminEvents,
  searchEntities
} from "../remote/adminQueries.js";
import type { AuthenticatedClient } from "../remote/auth0.js";
import { authStamp, principalFromClient, requestIdFromHeader, type ToolContext } from "../remote/context.js";
import { CoreMemoryRepository, coreSlots, loadCoreMemoryState } from "../remote/coreMemory.js";
import type { Queryable } from "../remote/db-types.js";
import { addSemanticQuery } from "../remote/embeddingPipeline.js";
import { EntityRepository, resolveEntityFilter, type EntityFilter } from "../remote/entities.js";
import { ArchiveNotFoundError, ArchiveValidationError } from "../remote/errors.js";
import { LifeArchiveRepository, mapCaptureError, type ParsedCaptureEdges } from "../remote/lifeArchive.js";
import { getEventIncludeValues, parseUpdateCoreMemoryArgs, type UploadMeta } from "../remote/schemas.js";
import {
  addEdge,
  adminAuditLogQuerySchema,
  adminBackfillSchema,
  adminCoreRevertSchema,
  adminEdgeSchema,
  adminEditSchema,
  adminMergeEntitiesSchema,
  adminMergeEventsSchema,
  adminReasonSchema,
  archiveEdge,
  archiveEvent,
  confirmEvent,
  dashboardProfile,
  duplicatesReport,
  editEvent,
  listAuditLog,
  mergeEntities,
  mergeEvents,
  restoreEvent,
  revertCoreMemory,
  type ActionActor
} from "../remote/adminActions.js";
import { digestAny, withAudit, type AuditHandle } from "../remote/audit.js";
import { kickPendingExtractions, persistBlobRows, prepareBlob, type PreparedBlob } from "../remote/blobs.js";
import { holdUploadSlot } from "./uploadSlot.js";
import { embedEvent, runEmbeddingSweep } from "../remote/embeddingPipeline.js";

export type AdminRouteOptions = {
  /** The guard chain every admin route runs behind (createApp's adminGuards). */
  adminGuards: readonly express.RequestHandler[];
  /** Added in front of every write route: memory:write and the remote-writes switch. */
  writeGuards?: readonly express.RequestHandler[];
  /**
   * Middleware of the upload contract (blob store check, octet-stream, single-flight, the
   * X-Life-Archive-Upload-Meta header into res.locals.uploadMeta, express.raw with the size limit).
   */
  uploadPipeline?: readonly express.RequestHandler[];
};

/** Prefix of the recall session id of dashboard searches (never written to life_recall_hits). */
export const DASHBOARD_SESSION_PREFIX = "dashboard:";

/**
 * Non-GET admin routes that only read. Every other non-GET admin route is registered through
 * adminWrite (withAudit); a source scan allows exactly these paths without it.
 */
export const ADMIN_READ_ONLY_POSTS = ["/api/v1/admin/events/search", "/api/v1/admin/entities/search"] as const;

const pool: Queryable = { query: (text, params) => query(text, params) };

const idParam = z.string().trim().min(1).max(200);

/** Source text characters the event detail returns per attached blob. */
const DETAIL_SOURCE_TEXT_CHARS = 4_000;

function adminContext(res: express.Response): ToolContext {
  return {
    principal: principalFromClient(
      res.locals.hermesClient as AuthenticatedClient | undefined,
      requestIdFromHeader(res.getHeader("X-Hermes-Request-Id"))
    )
  };
}

const noStore: express.RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

type Handler = (req: express.Request, res: express.Response) => Promise<Record<string, unknown>>;

function route(handler: Handler): express.RequestHandler {
  return async (req, res, next) => {
    try {
      const body = await handler(req, res);
      if (!res.headersSent) res.json({ ok: true, ...body });
    } catch (error) {
      next(error);
    }
  };
}

function entityFields(filter: EntityFilter | undefined): Record<string, unknown> {
  if (!filter) return {};
  return { entityResolved: filter.resolved, entityMatches: filter.entities };
}

/** Result of an admin write action handler. */
export type AdminWriteOutcome = {
  body: Record<string, unknown>;
  status?: number;
  /** Post-commit work (embedding, extraction kick); its result is merged into the response. */
  after?: () => Promise<Record<string, unknown> | void>;
};

export type AdminWriteContext<T, P> = {
  input: T;
  prepared: P;
  db: Queryable;
  audit: AuditHandle;
  who: ActionActor;
  req: express.Request;
  res: express.Response;
};

export type AdminWriteSpec<T, P = undefined> = {
  method: "post" | "put";
  path: string;
  /** Audit action of the request-level row. */
  action: string;
  /** Parses (zod) the request input; a failure is a 400 before any transaction starts. */
  parse: (req: express.Request, res: express.Response) => T;
  /** Work before the transaction (e.g. storing blob bytes). */
  prepare?: (input: T, req: express.Request, res: express.Response) => Promise<P>;
  /** The action, inside withAudit on the audit transaction client. */
  handler: (context: AdminWriteContext<T, P>) => Promise<AdminWriteOutcome>;
  /** Capture-like input for mapping pg errors after the rollback (supersedes conflicts). */
  errorInput?: (input: T, req: express.Request) => ParsedCaptureEdges;
  /** Extra middleware between the write guards and the handler (upload pipeline). */
  pre?: readonly express.RequestHandler[];
};

/** Every write route registered through adminWrite, for the source scan and the docs. */
export const ADMIN_WRITE_ROUTES: Array<{ method: string; path: string; action: string }> = [];

function authStampFor(who: ActionActor) {
  return authStamp(who.ctx);
}

/** Fields whose edited value is an enum (kept verbatim in the audit row); every other value is digested. */
const EDIT_AUDIT_VERBATIM_FIELDS: ReadonlySet<string> = new Set(["type", "sensitivity", "occurredAt"]);

/**
 * The audit input of event.edit: the edited field names and, per field, the new value as a
 * { chars, sha256 } digest (metadata as a whole). Never the patch itself: short metadata or
 * project values must not reach the append-only audit log verbatim.
 */
export function editAuditInput(patch: Record<string, unknown>): { fields: string[]; values: Record<string, unknown> } {
  const fields = Object.keys(patch).filter((key) => patch[key] !== undefined).sort();
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const value = patch[field];
    values[field] = value === null ? null : EDIT_AUDIT_VERBATIM_FIELDS.has(field) && typeof value === "string" ? value : digestAny(value);
  }
  return { fields, values };
}

function actorOf(res: express.Response, audit: AuditHandle): ActionActor {
  return { actor: audit.actor, ctx: adminContext(res) };
}

export function registerAdminRoutes(app: express.Express, options: AdminRouteOptions): void {
  const guards = [...options.adminGuards, noStore];
  const writeGuards = [...options.adminGuards, ...(options.writeGuards ?? []), noStore];
  const repo = new LifeArchiveRepository();

  /** Registers one audited write route (see the header comment). */
  function adminWrite<T, P = undefined>(spec: AdminWriteSpec<T, P>): void {
    if (!ADMIN_WRITE_ROUTES.some((item) => item.method === spec.method.toUpperCase() && item.path === spec.path)) {
      ADMIN_WRITE_ROUTES.push({ method: spec.method.toUpperCase(), path: spec.path, action: spec.action });
    }
    const handler: express.RequestHandler = async (req, res, next) => {
      let input: T;
      try {
        input = spec.parse(req, res);
      } catch (error) {
        next(error);
        return;
      }
      // Upload routes keep the single-flight slot until the work is done, even if the client left.
      const releaseUpload = holdUploadSlot(res);
      try {
        const prepared = (spec.prepare ? await spec.prepare(input, req, res) : undefined) as P;
        let auditId = "";
        let outcome: AdminWriteOutcome;
        try {
          outcome = await withAudit(req, res, spec.action, async (db, audit) => {
            auditId = audit.id;
            return spec.handler({ input, prepared, db, audit, who: actorOf(res, audit), req, res });
          });
        } catch (error) {
          throw await mapCaptureError(error, spec.errorInput?.(input, req) ?? {});
        }
        let afterBody: Record<string, unknown> = {};
        if (outcome.after) {
          try {
            afterBody = (await outcome.after()) ?? {};
          } catch (error) {
            console.warn(
              JSON.stringify({ level: "warn", event: "admin_write_after_failed", action: spec.action, error: error instanceof Error ? error.name : "error" })
            );
            afterBody = { afterCommit: "failed" };
          }
        }
        if (!res.headersSent) res.status(outcome.status ?? 200).json({ ok: true, ...outcome.body, ...afterBody, auditId });
      } catch (error) {
        next(error);
      } finally {
        releaseUpload();
      }
    };
    app[spec.method](spec.path, ...writeGuards, ...(spec.pre ?? []), handler);
  }

  const idFrom = (req: express.Request) => idParam.parse(req.params.id);

  // Filter-only listing. A search text in the query string is refused: it would end up in
  // access logs, browser history and the request audit path.
  app.get(
    "/api/v1/admin/events",
    ...guards,
    route(async (req, res) => {
      if (Object.prototype.hasOwnProperty.call(req.query, "q")) {
        res.status(400).json({ ok: false, error: "Search text is not accepted in a URL; use POST /api/v1/admin/events/search." });
        return {};
      }
      const input = adminEventsQuerySchema.parse(req.query);
      const filter = input.entity ? await resolveEntityFilter(pool, input.entity) : undefined;
      if (filter && !filter.resolved) return { events: [], nextCursor: null, ...entityFields(filter) };
      const page = await listAdminEvents(pool, eventFilterOptions(input, filter?.entityIds), {
        limit: input.limit,
        cursor: input.cursor
      });
      return { ...page, ...entityFields(filter) };
    })
  );

  // Fused recall with the dashboard filters. The session id starts with 'dashboard:', so the
  // search is never logged into life_recall_hits (it would skew the recall evaluation).
  app.post(
    "/api/v1/admin/events/search",
    ...guards,
    route(async (req, res) => {
      const input = adminSearchBodySchema.parse(req.body ?? {});
      const filter = input.entity ? await resolveEntityFilter(pool, input.entity) : undefined;
      if (filter && !filter.resolved) return { results: [], semanticRecall: "skipped", ...entityFields(filter) };
      const requestId = adminContext(res).principal?.requestId ?? randomUUID();
      const base = {
        ...eventFilterOptions(input, filter?.entityIds),
        limit: input.limit,
        sessionId: `${DASHBOARD_SESSION_PREFIX}${requestId}`,
        tool: "dashboard",
        ...(filter ? { entityName: input.entity } : {})
      };
      const semantic = await addSemanticQuery(input.q, base);
      const results = await repo.recall(input.q, semantic.options);
      return { results, semanticRecall: semantic.status, ...entityFields(filter) };
    })
  );

  app.get(
    "/api/v1/admin/events/:id",
    ...guards,
    route(async (req, res) => {
      const id = idParam.parse(req.params.id);
      const detail = await repo.getEvent(id, getEventIncludeValues, adminContext(res), pool, { maxChars: DETAIL_SOURCE_TEXT_CHARS });
      return { ...detail, embedding: await eventEmbeddingState(pool, id, loadConfig()) };
    })
  );

  app.get(
    "/api/v1/admin/facets",
    ...guards,
    route(async () => ({ ...(await adminFacets(pool)) }))
  );

  app.get(
    "/api/v1/admin/graph",
    ...guards,
    route(async (req) => {
      const input = adminGraphQuerySchema.parse(req.query);
      return { ...(await adminGraph(pool, { project: input.project, limit: input.limit })) };
    })
  );

  app.post(
    "/api/v1/admin/entities/search",
    ...guards,
    route(async (req) => {
      const input = adminEntitySearchSchema.parse(req.body ?? {});
      return searchEntities(pool, input);
    })
  );

  app.get(
    "/api/v1/admin/entities/:id",
    ...guards,
    route(async (req) => {
      const id = idParam.parse(req.params.id);
      const entities = new EntityRepository();
      const entity = await entities.getEntity(pool, id);
      if (!entity) throw new ArchiveNotFoundError(`No entity with id ${id.slice(0, 200)}.`);
      const ids = await entities.expandMerged(pool, [entity.id]);
      return {
        entity,
        redirectedFrom: entity.id === id ? null : id,
        events: await entities.eventsForEntity(pool, ids, { limit: 100 }),
        relatedEntities: await entities.relatedEntities(pool, ids, { limit: 20 })
      };
    })
  );

  app.get(
    "/api/v1/admin/core-memory",
    ...guards,
    route(async (req) => {
      const { project } = z.object({ project: z.string().trim().max(200).optional() }).strict().parse(req.query);
      const core = new CoreMemoryRepository();
      const state = await loadCoreMemoryState(core, project || undefined);
      const history: Record<string, unknown> = {};
      for (const slot of coreSlots) history[slot] = await core.slotHistory(slot, 20);
      return {
        ...state,
        allProjects: await core.latestSnapshots({ status: "all", limit: 200 }),
        history,
        ...(project ? { projectHistory: await core.snapshotHistory(project, 20) } : {})
      };
    })
  );

  app.get(
    "/api/v1/admin/health",
    ...guards,
    route(async () => ({ ...(await adminHealth(pool, loadConfig(), requiredSchemaMigration)) }))
  );

  // ---------------------------------------------------------------------------------------------
  // Read-only helpers of the write views

  app.get(
    "/api/v1/admin/duplicates",
    ...guards,
    route(async () => ({ ...(await duplicatesReport(pool, loadConfig())) }))
  );

  app.get(
    "/api/v1/admin/audit-log",
    ...guards,
    route(async (req) => ({ ...(await listAuditLog(pool, adminAuditLogQuerySchema.parse(req.query))) }))
  );

  // ---------------------------------------------------------------------------------------------
  // Write actions (all through adminWrite)

  /** Embeds a new version after the commit (bounded interactive provider; failures are queued). */
  const embedAfter = (event: { id: string } | null) => async () => {
    if (!event) return {};
    const status = await embedEvent(new LifeArchiveRepository(), event as Parameters<typeof embedEvent>[1], undefined, { interactive: true });
    return { embedding: status };
  };

  adminWrite({
    method: "post",
    path: "/api/v1/admin/events/:id/edit",
    action: "event.edit",
    parse: (req) => ({ id: idFrom(req), patch: adminEditSchema.parse(req.body ?? {}) }),
    errorInput: (input) => ({ supersedes: input.id }),
    handler: async ({ input, db, audit, who }) => {
      const result = await editEvent(db, input.id, input.patch, who);
      audit.set("event", input.id, editAuditInput(input.patch), {
        unchanged: result.unchanged,
        changed: result.changed,
        newId: result.event?.id ?? null
      });
      return {
        body: { unchanged: result.unchanged, previousId: result.previousId, event: result.event, changed: result.changed },
        after: embedAfter(result.event)
      };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/events/:id/confirm",
    action: "event.confirm",
    parse: (req) => ({ id: idFrom(req), body: z.object({}).strict().parse(req.body ?? {}) }),
    errorInput: (input) => ({ supersedes: input.id }),
    handler: async ({ input, db, audit, who }) => {
      const result = await confirmEvent(db, input.id, who);
      audit.set("event", input.id, {}, { unchanged: result.unchanged, newId: result.event?.id ?? null });
      return {
        body: { unchanged: result.unchanged, previousId: result.previousId, event: result.event },
        after: embedAfter(result.event)
      };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/events/:id/archive",
    action: "event.archive",
    parse: (req) => ({ id: idFrom(req), ...adminReasonSchema.parse(req.body ?? {}) }),
    handler: async ({ input, db, audit }) => {
      const result = await archiveEvent(db, input.id, input.reason);
      audit.set("event", input.id, { reason: input.reason ?? null }, { unchanged: result.unchanged, deletedEmbeddings: result.deletedEmbeddings ?? null });
      return { body: { ...result } };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/events/:id/restore",
    action: "event.restore",
    parse: (req) => ({ id: idFrom(req), ...adminReasonSchema.parse(req.body ?? {}) }),
    handler: async ({ input, db, audit }) => {
      const result = await restoreEvent(db, input.id, input.reason);
      audit.set("event", input.id, { reason: input.reason ?? null }, { unchanged: result.unchanged });
      return { body: { ...result } };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/events/merge",
    action: "event.merge",
    parse: (req) => adminMergeEventsSchema.parse(req.body ?? {}),
    handler: async ({ input, db, audit, who }) => {
      const result = await mergeEvents(db, input, who);
      audit.set("event", input.winnerId, { winnerId: input.winnerId, loserIds: input.loserIds, reason: input.reason ?? null }, { losers: result.losers });
      return { body: { ...result } };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/edges",
    action: "edge.add",
    parse: (req) => adminEdgeSchema.parse(req.body ?? {}),
    errorInput: (input) => (input.relation === "supersedes" ? { supersedes: input.toId } : {}),
    handler: async ({ input, db, audit, who }) => {
      const result = await addEdge(db, input, who);
      audit.set("edge", result.edge?.id ?? null, {
        fromId: input.fromId,
        toId: input.toId,
        relation: input.relation,
        metadataKeys: input.metadata ? Object.keys(input.metadata).sort() : [],
        metadata: input.metadata ? digestAny(input.metadata) : null
      }, {
        unchanged: result.unchanged
      });
      return { body: { ...result }, status: result.unchanged ? 200 : 201 };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/edges/:id/archive",
    action: "edge.archive",
    parse: (req) => ({ id: idFrom(req), ...adminReasonSchema.parse(req.body ?? {}) }),
    handler: async ({ input, db, audit }) => {
      const result = await archiveEdge(db, input.id, input.reason);
      audit.set("edge", input.id, { reason: input.reason ?? null, relation: result.edge.relation }, { unchanged: result.unchanged });
      return { body: { ...result } };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/entities/merge",
    action: "entity.merge",
    parse: (req) => adminMergeEntitiesSchema.parse(req.body ?? {}),
    handler: async ({ input, db, audit, who }) => {
      const result = await mergeEntities(db, input, who);
      audit.set("entity", result.intoId, { intoId: input.intoId, fromIds: input.fromIds }, { merged: result.merged.map((item) => ({ fromId: item.fromId, aliasAdded: item.aliasAdded })) });
      return { body: { ...result } };
    }
  });

  // The dashboard is the profile editor: NOT subject to LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES.
  // Content is sanitised and secret-checked by the repository; the audit row keeps digests only.
  adminWrite({
    method: "put",
    path: "/api/v1/admin/core-memory",
    action: "core_memory.update",
    parse: (req) => parseUpdateCoreMemoryArgs(req.body ?? {}),
    handler: async ({ input, db, audit, who }) => {
      const core = new CoreMemoryRepository();
      const auth = authStampFor(who);
      const createdByProfile = dashboardProfile(who.actor);
      if (input.scope === "profile") {
        const written = await core.setSlot(db, input.slot!, input.content, { createdByProfile, auth });
        audit.set("core_memory", input.slot!, { scope: "profile", slot: input.slot, content: input.content }, { id: written.id });
        return { body: { scope: "profile", written }, after: async () => ({ ...(await loadCoreMemoryState(core)) }) };
      }
      const written = await core.saveSnapshot(db, {
        project: input.project!,
        summary: input.content,
        title: input.title,
        status: input.status,
        createdByProfile,
        auth
      });
      // Like event.edit, the project name is digested: target is the new snapshot row's id.
      audit.set("project_snapshot", written.id, { scope: "project", project: digestAny(input.project), content: input.content, title: input.title, status: input.status }, {
        id: written.id
      });
      return { body: { scope: "project", written }, after: async () => ({ ...(await loadCoreMemoryState(core, input.project)) }) };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/core-memory/revert",
    action: "core_memory.revert",
    parse: (req) => adminCoreRevertSchema.parse(req.body ?? {}),
    handler: async ({ input, db, audit, who }) => {
      const result = await revertCoreMemory(db, input, who);
      audit.set(
        result.scope === "profile" ? "core_memory" : "project_snapshot",
        "slot" in input ? input.slot : result.written.id,
        "slot" in input ? { ...input } : { ...input, project: digestAny(input.project) },
        {
          id: result.written.id,
          revertedTo: result.revertedTo
        }
      );
      return { body: { ...result } };
    }
  });

  // Same contract as POST /api/v1/uploads; the bytes are stored before the transaction (a
  // stored object whose rows roll back is a harmless content-addressed orphan).
  adminWrite<UploadMeta & { bytes: Uint8Array }, PreparedBlob>({
    method: "post",
    path: "/api/v1/admin/uploads",
    action: "file.upload",
    pre: options.uploadPipeline ?? [],
    parse: (req, res) => {
      const bytes = Buffer.isBuffer(req.body) ? req.body : null;
      if (!bytes || bytes.byteLength === 0) throw new ArchiveValidationError("The request body is empty.");
      const meta = res.locals.uploadMeta as UploadMeta | undefined;
      if (!meta) throw new ArchiveValidationError("X-Life-Archive-Upload-Meta is required.");
      return { ...meta, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    },
    prepare: (input) => prepareBlob({ bytes: input.bytes, mime: input.mime, filename: input.filename, expectedSha256: input.sha256 }),
    handler: async ({ input, prepared, db, audit, res, who }) => {
      const persisted = await persistBlobRows(
        db,
        prepared,
        {
          eventId: input.event_id,
          newEvent: input.title ? { title: input.title, summary: input.summary, project: input.project, sensitivity: input.sensitivity } : undefined,
          kind: input.kind,
          createdByProfile: dashboardProfile(who.actor)
        },
        adminContext(res)
      );
      audit.set("blob", prepared.sha256, { sha256: prepared.sha256, size: prepared.byteSize, mime: prepared.mime, eventId: input.event_id ?? null, newEvent: Boolean(input.title) }, {
        eventId: persisted.event.id,
        eventCreated: persisted.event.created,
        sourceId: persisted.source.id
      });
      return {
        status: 201,
        body: { ...persisted, downloadPath: `/api/v1/blobs/${prepared.sha256}` },
        after: async () => {
          kickPendingExtractions();
        }
      };
    }
  });

  adminWrite({
    method: "post",
    path: "/api/v1/admin/embeddings/backfill",
    action: "embeddings.backfill",
    parse: (req) => adminBackfillSchema.parse(req.body ?? {}),
    handler: async ({ input, audit }) => {
      audit.set("embeddings", null, { limit: input.limit, retryDead: input.retryDead });
      return { body: { limit: input.limit, retryDead: input.retryDead }, after: async () => ({ result: await runEmbeddingSweep({ limit: input.limit, retryDead: input.retryDead }) }) };
    }
  });

}
