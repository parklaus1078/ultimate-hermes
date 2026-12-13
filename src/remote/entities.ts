// Entities (improvement 7): typed entities with aliases, resolved on the server at capture time,
// and entity-centric reads ("everything connected to X").
// * life_entities: one row per (type, name_key = lower(btrim(name))); get-or-create is
//   `insert ... on conflict (type, name_key) do nothing` with a select fallback.
// * life_entity_aliases: append-only alternative names (alias_key = lower(btrim(alias))).
// * life_entity_merges: append-only redirects from a duplicate to the entity it was merged into.
//   Every read follows them to the canonical entity (depth <= 10) and every entity filter
//   includes the ids merged into it.
// * life_event_entities: event <-> entity links with a relation ('related' by default, 'project'
//   for the automatic project link). Insert-only; a superseding event inherits its predecessor's
//   links (inheritFromPredecessor in lifeArchive.ts).
// Every repository method takes the Queryable first, so it can run on a caller's transaction.
//
// Note: this module and lifeArchive.ts import each other. Both only use the other's exports
// inside functions (never at module evaluation), which ES modules allow.
import { randomUUID } from "node:crypto";
import { withTransaction } from "../db/client.js";
import type { AuthStamp } from "./context.js";
import type { Queryable } from "./db-types.js";
import { ArchiveValidationError } from "./errors.js";
import { buildEventFilters, summaryFromRow, summarySelect, type LifeArchiveEventSummary } from "./lifeArchive.js";
import { containsSecret } from "./redact.js";
import { registerSweepStep } from "./sweeper.js";
import { ENTITY_RELATION_PATTERN, entityTypeValues, type EntityInput, type LifeEntityType } from "./schemas.js";

export { entityInputSchema, entityTypeValues, type EntityInput, type LifeEntityType } from "./schemas.js";

/** Sweeper step name of the continuous project-entity backfill. */
export const PROJECT_ENTITY_SWEEP_STEP = "project-entities";
/** Events linked per sweep (one transaction). */
export const PROJECT_ENTITY_SWEEP_LIMIT = 200;

/** Merge redirects are followed at most this many steps. */
export const ENTITY_MERGE_MAX_DEPTH = 10;
/** Longest entity name / alias (characters). */
export const ENTITY_NAME_MAX_CHARS = 200;
/** Relation of the automatic project link (capture and backfill). */
export const PROJECT_ENTITY_RELATION = "project";
/** Default relation of an `entities` item. */
export const DEFAULT_ENTITY_RELATION = "related";
/** Type of a new entity when the caller gives none. */
export const DEFAULT_ENTITY_TYPE: LifeEntityType = "concept";

export type EntityRef = { id: string; type: LifeEntityType; name: string };

export type LifeEntity = EntityRef & {
  /** Aliases of the entity and of every entity merged into it, plus the merged entities' names. */
  aliases: string[];
  /** Ids of entities merged (directly or transitively) into this one. */
  mergedFrom: string[];
  createdAt: Date;
};

export type EntityResolution = {
  /** The best canonical match, or null. */
  entity: EntityRef | null;
  matchedBy: "name" | "alias" | null;
  /** Other canonical entities that matched the name (other types, or alias matches). */
  ambiguousWith: EntityRef[];
};

export type ResolvedEntity = EntityRef & { created: boolean; ambiguousWith?: EntityRef[] };

/** One entity link a capture created or confirmed. */
export type CaptureEntityLink = { id: string; type: LifeEntityType; name: string; relation: string; created: boolean };

export type RelatedEntity = EntityRef & { sharedEvents: number };

export type EntityListItem = EntityRef & { events: number; createdAt: Date };

export type EntityCandidate = EntityRef & { similarity: number };

/** Trim + lower-case; must be one of entityTypeValues, else ArchiveValidationError. */
export function normalizeEntityType(value: unknown): LifeEntityType {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if ((entityTypeValues as readonly string[]).includes(normalized)) return normalized as LifeEntityType;
  throw new ArchiveValidationError(`Unknown entity type ${JSON.stringify(String(value ?? "")).slice(0, 60)}. Use one of: ${entityTypeValues.join(", ")}.`);
}

function optionalEntityType(value: unknown): LifeEntityType | null {
  return value === undefined || value === null || value === "" ? null : normalizeEntityType(value);
}

/** Strips leading / trailing spaces only, like SQL btrim(text). */
function btrimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "");
}

/**
 * Trimmed name cut to 200 code points. Whitespace that JavaScript trims but SQL btrim keeps
 * (e.g. a lone newline) falls back to the space-only trim, so a name the backfill selected with
 * `btrim(...) <> ''` never becomes empty here. Empty -> ArchiveValidationError.
 */
export function cleanEntityName(value: unknown, what = "Entity name"): string {
  const raw = typeof value === "string" ? value : "";
  const trimmed = raw.trim() || btrimSpaces(raw);
  const cut = Array.from(trimmed).slice(0, ENTITY_NAME_MAX_CHARS).join("");
  const clean = cut.trim() || btrimSpaces(cut);
  if (!clean) throw new ArchiveValidationError(`${what} is required.`);
  return clean;
}

/** Name of the project entity for a project string (same rule in capture and backfill). */
export function projectEntityName(project: string): string {
  return cleanEntityName(project, "Project name");
}

function assertNoSecrets(texts: readonly string[]): void {
  for (const text of texts) {
    if (containsSecret(text)) throw new ArchiveValidationError("Entity names and aliases must not contain secrets.");
  }
}

function normalizeRelation(value: unknown): string {
  if (value === undefined || value === null || value === "") return DEFAULT_ENTITY_RELATION;
  const relation = String(value).trim();
  if (!ENTITY_RELATION_PATTERN.test(relation)) {
    throw new ArchiveValidationError("Entity relation must be lower-case letters, digits and _ (max 64), starting with a letter.");
  }
  return relation;
}

function refFromRow(row: Record<string, unknown>): EntityRef {
  return { id: String(row.id), type: String(row.type) as LifeEntityType, name: String(row.name) };
}

/**
 * CTE fragment `canon(start_id, canonical_id)`: follows life_entity_merges from each id of
 * `startSql` (a query with one column `id`) to the last redirect, at most 10 steps. Needs
 * `with recursive`.
 */
function canonicalCte(startSql: string): string {
  return `merge_chain(start_id, id, depth) as (
       select s.id, s.id, 0 from (${startSql}) s
       union all
       select c.start_id, m.into_entity_id, c.depth + 1
       from merge_chain c
       join life_entity_merges m on m.from_entity_id = c.id
       where c.depth < ${ENTITY_MERGE_MAX_DEPTH}
     ), canon as (
       select distinct on (start_id) start_id, id as canonical_id
       from merge_chain
       order by start_id, depth desc
     )`;
}

export class EntityRepository {
  /** id -> canonical id (itself when not merged). Unknown ids map to themselves. */
  async canonicalIds(db: Queryable, ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const result = await db.query(
      `with recursive ${canonicalCte("select unnest($1::text[]) as id")}
       select start_id, canonical_id from canon`,
      [unique]
    );
    const map = new Map<string, string>(unique.map((id) => [id, id]));
    for (const row of result.rows as Array<Record<string, unknown>>) map.set(String(row.start_id), String(row.canonical_id));
    return map;
  }

  /** The ids themselves plus every id merged (directly or transitively) into them. */
  async expandMerged(db: Queryable, ids: readonly string[]): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const result = await db.query(
      `with recursive merged(id, depth) as (
         select unnest($1::text[]), 0
         union all
         select m.from_entity_id, t.depth + 1
         from merged t
         join life_entity_merges m on m.into_entity_id = t.id
         where t.depth < ${ENTITY_MERGE_MAX_DEPTH}
       )
       select distinct id from merged`,
      [unique]
    );
    const out = new Set(unique);
    for (const row of result.rows as Array<Record<string, unknown>>) out.add(String(row.id));
    return [...out];
  }

  /**
   * Resolves a name to a canonical entity: name_key or alias_key match (optionally of one
   * type), redirected through merges. Several canonical matches: an exact name match wins, then
   * a name (not alias) match, then the oldest; the others are returned in ambiguousWith.
   */
  async resolve(db: Queryable, input: { name: string; type?: string | null }): Promise<EntityResolution> {
    const name = cleanEntityName(input.name);
    const type = optionalEntityType(input.type);
    const result = await db.query(
      `with recursive matched as (
         select en.id, 0 as pref
         from life_entities en
         where en.name_key = lower(btrim($1)) and ($2::text is null or en.type = $2)
         union all
         select a.entity_id as id, 1 as pref
         from life_entity_aliases a
         join life_entities en on en.id = a.entity_id
         where a.alias_key = lower(btrim($1)) and ($2::text is null or en.type = $2)
       ), ${canonicalCte("select distinct id from matched")}
       select ce.id, ce.type, ce.name, ce.created_at,
              min(m.pref) as pref,
              bool_or(ce.name = btrim($1)) as exact
       from matched m
       join canon c on c.start_id = m.id
       join life_entities ce on ce.id = c.canonical_id
       group by ce.id, ce.type, ce.name, ce.created_at
       order by exact desc, min(m.pref) asc, ce.created_at asc, ce.id asc`,
      [name, type]
    );
    const rows = result.rows as Array<Record<string, unknown>>;
    if (rows.length === 0) return { entity: null, matchedBy: null, ambiguousWith: [] };
    const [best, ...others] = rows;
    return {
      entity: refFromRow(best!),
      matchedBy: Number(best!.pref) === 0 ? "name" : "alias",
      ambiguousWith: others.map(refFromRow)
    };
  }

  /**
   * Resolves the name (and aliases) to an existing canonical entity, else creates it
   * (`insert ... on conflict (type, name_key) do nothing`, type default 'concept', select
   * fallback when a concurrent writer won). Aliases are added to the resolved entity
   * (`on conflict do nothing`). Runs on the caller's transaction. Never secret-checks (the
   * backfill must not fail on stored project names); capture checks its `entities` items.
   */
  async resolveOrCreate(
    db: Queryable,
    input: Pick<EntityInput, "name" | "aliases"> & { type?: string | null },
    stamp: { auth?: AuthStamp | null; createdByProfile?: string | null } = {}
  ): Promise<ResolvedEntity> {
    const name = cleanEntityName(input.name);
    const type = optionalEntityType(input.type);
    const aliases = [...new Set((input.aliases ?? []).map((alias) => cleanEntityName(alias, "Entity alias")))];

    let resolved: ResolvedEntity;
    const found = await this.resolve(db, { name, type });
    if (found.entity) {
      resolved = { ...found.entity, created: false, ...(found.ambiguousWith.length > 0 ? { ambiguousWith: found.ambiguousWith } : {}) };
    } else {
      const newType = type ?? DEFAULT_ENTITY_TYPE;
      const metadata: Record<string, unknown> = {};
      if (stamp.createdByProfile) metadata.createdByProfile = stamp.createdByProfile;
      if (stamp.auth) metadata.auth = stamp.auth;
      const inserted = await db.query(
        `insert into life_entities (id, type, name, metadata)
         values ($1, $2, $3, $4::jsonb)
         on conflict (type, name_key) do nothing
         returning id, type, name`,
        [`life_ent_${randomUUID().replaceAll("-", "")}`, newType, name, JSON.stringify(metadata)]
      );
      if (inserted.rows[0]) {
        resolved = { ...refFromRow(inserted.rows[0]), created: true };
      } else {
        // A concurrent writer created it first: read it and follow any merge redirect.
        const existing = await db.query(
          `with recursive ${canonicalCte("select id from life_entities where type = $1 and name_key = lower(btrim($2))")}
           select ce.id, ce.type, ce.name from canon c join life_entities ce on ce.id = c.canonical_id limit 1`,
          [newType, name]
        );
        if (!existing.rows[0]) throw new Error("Entity get-or-create found no row after an insert conflict.");
        resolved = { ...refFromRow(existing.rows[0]), created: false };
      }
    }

    const newAliases = aliases.filter((alias) => alias.toLowerCase() !== resolved.name.trim().toLowerCase());
    if (newAliases.length > 0) {
      const values: unknown[] = [];
      const rows = newAliases.map((alias) => {
        values.push(`life_ent_alias_${randomUUID().replaceAll("-", "")}`, resolved.id, alias);
        const base = values.length - 3;
        return `($${base + 1}, $${base + 2}, $${base + 3})`;
      });
      await db.query(
        `insert into life_entity_aliases (id, entity_id, alias)
         values ${rows.join(", ")}
         on conflict (entity_id, alias_key) do nothing`,
        values
      );
    }
    return resolved;
  }

  /** Links an event to an entity (insert-only, idempotent). Returns true when a row was added. */
  async linkEvent(db: Queryable, eventId: string, entityId: string, relation: string = DEFAULT_ENTITY_RELATION): Promise<boolean> {
    const result = await db.query(
      `insert into life_event_entities (event_id, entity_id, relation)
       values ($1, $2, $3)
       on conflict do nothing`,
      [eventId, entityId, normalizeRelation(relation)]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * capture_event's entity step: resolve-or-create each item and the project (type project,
   * relation project), then link them to the event. Runs on the capture transaction.
   */
  async linkCaptureEntities(
    db: Queryable,
    eventId: string,
    items: readonly EntityInput[],
    project: string | null,
    stamp: { auth?: AuthStamp | null; createdByProfile?: string | null } = {}
  ): Promise<CaptureEntityLink[]> {
    assertNoSecrets(items.flatMap((item) => [item.name, ...(item.aliases ?? [])]));
    const wanted: Array<{ input: Pick<EntityInput, "name" | "aliases"> & { type?: string | null }; relation: string }> = items.map((item) => ({
      input: { name: item.name, type: item.type ?? null, aliases: item.aliases },
      relation: normalizeRelation(item.relation)
    }));
    if (project?.trim()) {
      wanted.push({ input: { name: projectEntityName(project), type: "project" }, relation: PROJECT_ENTITY_RELATION });
    }
    const links: CaptureEntityLink[] = [];
    const seen = new Set<string>();
    const cache = new Map<string, ResolvedEntity>();
    for (const { input, relation } of wanted) {
      const cacheKey = `${input.type ?? ""}\u0000${input.name.trim().toLowerCase()}`;
      let entity = cache.get(cacheKey);
      if (!entity || (input.aliases?.length ?? 0) > 0) {
        const resolved = await this.resolveOrCreate(db, input, stamp);
        entity = entity ? { ...resolved, created: entity.created || resolved.created } : resolved;
        cache.set(cacheKey, entity);
      }
      const key = `${entity.id}\u0000${relation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await this.linkEvent(db, eventId, entity.id, relation);
      links.push({ id: entity.id, type: entity.type, name: entity.name, relation, created: entity.created });
    }
    return links;
  }

  /** One entity (redirected to its canonical entity) with aliases and merged ids, or null. */
  async getEntity(db: Queryable, id: string): Promise<LifeEntity | null> {
    const canonical = (await this.canonicalIds(db, [id])).get(id) ?? id;
    const row = (await db.query(`select id, type, name, created_at from life_entities where id = $1`, [canonical])).rows[0] as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const family = await this.expandMerged(db, [canonical]);
    const mergedFrom = family.filter((member) => member !== canonical);
    const names = await db.query(
      `select alias as name, created_at from life_entity_aliases where entity_id = any($1::text[])
       union all
       select name, created_at from life_entities where id = any($2::text[])
       order by created_at asc`,
      [family, mergedFrom]
    );
    const own = String(row.name).trim().toLowerCase();
    const aliases: string[] = [];
    const keys = new Set([own]);
    for (const entry of names.rows as Array<Record<string, unknown>>) {
      const alias = String(entry.name).trim();
      const key = alias.toLowerCase();
      if (!alias || keys.has(key)) continue;
      keys.add(key);
      aliases.push(alias);
    }
    return { ...refFromRow(row), aliases, mergedFrom, createdAt: row.created_at as Date };
  }

  /**
   * Events linked to any of the entity ids (pass canonical + merged ids) as summaries, newest
   * first; chain heads only unless includeHistory. A superseding event inherits its
   * predecessor's links, so the head is found through its own link row.
   */
  async eventsForEntity(
    db: Queryable,
    entityIds: readonly string[],
    options: { limit?: number; includeHistory?: boolean } = {}
  ): Promise<LifeArchiveEventSummary[]> {
    if (entityIds.length === 0) return [];
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 20), 1), 250);
    const params: unknown[] = [];
    const filters = buildEventFilters({ includeHistory: options.includeHistory, entityIds: [...entityIds] }, params);
    params.push(limit);
    const result = await db.query(
      `select ${summarySelect("e", options.includeHistory)} from life_events e
       where ${filters.join(" and ")}
       order by e.occurred_at desc, e.id desc
       limit $${params.length}`,
      params
    );
    return result.rows.map(summaryFromRow);
  }

  /**
   * Entities that share active head events with the given ones (canonical, merged duplicates
   * folded together), most shared events first.
   */
  async relatedEntities(db: Queryable, entityIds: readonly string[], options: { limit?: number } = {}): Promise<RelatedEntity[]> {
    if (entityIds.length === 0) return [];
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 10), 1), 50);
    const params: unknown[] = [[...entityIds]];
    const filters = buildEventFilters({}, params);
    const result = await db.query(
      `select o.entity_id, o.event_id
       from life_event_entities ee
       join life_events e on e.id = ee.event_id
       join life_event_entities o on o.event_id = ee.event_id and not (o.entity_id = any($1::text[]))
       where ee.entity_id = any($1::text[]) and ${filters.join(" and ")}
       group by o.entity_id, o.event_id
       order by max(e.occurred_at) desc, o.event_id asc, o.entity_id asc
       limit 5000`,
      params
    );
    const rows = result.rows as Array<Record<string, unknown>>;
    if (rows.length === 0) return [];
    const canonical = await this.canonicalIds(db, rows.map((row) => String(row.entity_id)));
    const own = new Set(entityIds);
    const shared = new Map<string, Set<string>>();
    for (const row of rows) {
      const id = canonical.get(String(row.entity_id)) ?? String(row.entity_id);
      if (own.has(id)) continue;
      const events = shared.get(id) ?? new Set<string>();
      events.add(String(row.event_id));
      shared.set(id, events);
    }
    if (shared.size === 0) return [];
    const hydrated = await db.query(`select id, type, name from life_entities where id = any($1::text[])`, [[...shared.keys()]]);
    return (hydrated.rows as Array<Record<string, unknown>>)
      .map((row) => ({ ...refFromRow(row), sharedEvents: shared.get(String(row.id))?.size ?? 0 }))
      .sort((a, b) => b.sharedEvents - a.sharedEvents || a.name.localeCompare(b.name))
      .slice(0, limit);
  }

  /** Close names (trigram similarity or substring) for an unknown name; canonical entities only. */
  async candidates(db: Queryable, name: string, options: { type?: string | null; limit?: number } = {}): Promise<EntityCandidate[]> {
    const cleaned = cleanEntityName(name);
    const type = optionalEntityType(options.type);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 5), 1), 20);
    const result = await db.query(
      `select en.id, en.type, en.name, similarity(en.name, $1)::double precision as similarity
       from life_entities en
       where ($2::text is null or en.type = $2)
         and not exists (select 1 from life_entity_merges m where m.from_entity_id = en.id)
         and (similarity(en.name, $1) >= 0.2 or en.name_key like '%' || $3 || '%' escape '\\')
       order by similarity desc, en.created_at asc
       limit $4`,
      [cleaned, type, escapeLike(cleaned.toLowerCase()), limit]
    );
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      ...refFromRow(row),
      similarity: Math.round(Number(row.similarity ?? 0) * 1000) / 1000
    }));
  }

  /** Canonical entities (merged duplicates left out) with their direct link counts; for the CLI and dashboard. */
  async list(db: Queryable, options: { type?: string | null; limit?: number; offset?: number } = {}): Promise<EntityListItem[]> {
    const type = optionalEntityType(options.type);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 1000);
    const offset = Math.max(Math.floor(options.offset ?? 0), 0);
    const result = await db.query(
      `select en.id, en.type, en.name, en.created_at,
              (select count(distinct ee.event_id) from life_event_entities ee where ee.entity_id = en.id)::bigint as events
       from life_entities en
       where ($1::text is null or en.type = $1)
         and not exists (select 1 from life_entity_merges m where m.from_entity_id = en.id)
       order by en.type asc, en.name_key asc, en.id asc
       limit $2 offset $3`,
      [type, limit, offset]
    );
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      ...refFromRow(row),
      events: Number(row.events ?? 0),
      createdAt: row.created_at as Date
    }));
  }

  /**
   * Continuous project backfill: events (archived and superseded included) with a non-empty
   * metadata.project and no 'project' link get one (resolve-or-create {type: project}).
   * Insert-only and idempotent. Returns how many links were added and how many events were read.
   */
  async backfillProjects(db: Queryable, options: { limit?: number } = {}): Promise<{ linked: number; scanned: number }> {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 200), 1), 5000);
    const result = await db.query(
      `select e.id, btrim(e.metadata->>'project') as project
       from life_events e
       where ${unlinkedProjectPredicate("e")}
       order by e.created_at asc, e.id asc
       limit $1`,
      [limit]
    );
    const rows = result.rows as Array<Record<string, unknown>>;
    const byName = new Map<string, ResolvedEntity>();
    let linked = 0;
    for (const row of rows) {
      const name = projectEntityName(String(row.project));
      const key = name.toLowerCase();
      let entity = byName.get(key);
      if (!entity) {
        entity = await this.resolveOrCreate(db, { name, type: "project" }, { createdByProfile: "project-backfill" });
        byName.set(key, entity);
      }
      if (await this.linkEvent(db, String(row.id), entity.id, PROJECT_ENTITY_RELATION)) linked += 1;
    }
    return { linked, scanned: rows.length };
  }

  /** Events that backfillProjects would still link. */
  async unlinkedProjectEvents(db: Queryable): Promise<number> {
    const result = await db.query(`select count(*)::bigint as count from life_events e where ${unlinkedProjectPredicate("e")}`);
    return Number(result.rows[0]?.count ?? 0);
  }

  /** Linked entities of one event (canonical, with the link relation); for get_event. */
  async entitiesForEvent(db: Queryable, eventId: string): Promise<Array<EntityRef & { relation: string }>> {
    const result = await db.query(
      `select entity_id, relation from life_event_entities where event_id = $1 order by relation asc, entity_id asc`,
      [eventId]
    );
    const links = result.rows as Array<Record<string, unknown>>;
    if (links.length === 0) return [];
    const canonical = await this.canonicalIds(db, links.map((link) => String(link.entity_id)));
    const ids = [...new Set([...canonical.values()])];
    const hydrated = await db.query(`select id, type, name from life_entities where id = any($1::text[])`, [ids]);
    const refs = new Map((hydrated.rows as Array<Record<string, unknown>>).map((row) => [String(row.id), refFromRow(row)]));
    const out: Array<EntityRef & { relation: string }> = [];
    const seen = new Set<string>();
    for (const link of links) {
      const id = canonical.get(String(link.entity_id)) ?? String(link.entity_id);
      const ref = refs.get(id);
      const key = `${id}\u0000${String(link.relation)}`;
      if (!ref || seen.has(key)) continue;
      seen.add(key);
      out.push({ ...ref, relation: String(link.relation) });
    }
    return out;
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/** SQL predicate: the event has a non-empty metadata.project and no 'project' entity link. */
export function unlinkedProjectPredicate(alias = "e"): string {
  // Only string projects, like the capture path (metadataProject ignores numbers and objects); and
  // only a link to a project-type entity counts, so an explicit `entities` item that uses the
  // relation name 'project' on another type never hides the real project link from the backfill.
  return `jsonb_typeof(${alias}.metadata->'project') = 'string'
         and coalesce(btrim(${alias}.metadata->>'project'), '') <> ''
         and not exists (
           select 1 from life_event_entities ee join life_entities en on en.id = ee.entity_id
           where ee.event_id = ${alias}.id and ee.relation = '${PROJECT_ENTITY_RELATION}' and en.type = 'project'
         )`;
}

/** The entity filter of recall_events / timeline / context_pack, resolved. */
export type EntityFilter = {
  name: string;
  resolved: boolean;
  /** Canonical matches (best first). */
  entities: EntityRef[];
  /** Canonical + merged ids used by the event filter (empty when unresolved). */
  entityIds: string[];
};

/**
 * Resolves an `entity` filter: every canonical entity whose name or alias matches (all types),
 * expanded with the ids merged into them. Unresolved -> resolved false, no ids.
 */
export async function resolveEntityFilter(db: Queryable, name: string): Promise<EntityFilter> {
  const repo = new EntityRepository();
  const resolution = await repo.resolve(db, { name });
  if (!resolution.entity) return { name, resolved: false, entities: [], entityIds: [] };
  const entities = [resolution.entity, ...resolution.ambiguousWith];
  const entityIds = await repo.expandMerged(db, entities.map((entity) => entity.id));
  return { name, resolved: true, entities, entityIds };
}

/**
 * Registers the maintenance step 'project-entities' (always, independent of embeddings): one
 * transaction per sweep links up to 200 events that have metadata.project but no project link,
 * e.g. events written by the Python plugin or the wiki import script.
 */
export function registerProjectEntitySweepStep(repo: EntityRepository = new EntityRepository()): void {
  registerSweepStep(PROJECT_ENTITY_SWEEP_STEP, async () => {
    const result = await withTransaction((db) => repo.backfillProjects(db, { limit: PROJECT_ENTITY_SWEEP_LIMIT }));
    if (result.linked > 0) console.log(JSON.stringify({ event: "project_entities_linked", linked: result.linked }));
    return result;
  });
}
