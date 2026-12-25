// Enumerations the write forms offer. Kept equal to src/remote/schemas.ts by a unit test
// (tests/unit/dashboard-lib.test.ts); the server validates every value again.

export const EVENT_TYPES = [
  "project",
  "ticket",
  "document",
  "decision",
  "incident",
  "legal",
  "career",
  "purchase",
  "research",
  "communication",
  "system",
  "source",
  "project_update",
  "event",
  "checkpoint"
];

export const SENSITIVITIES = ["public", "personal", "confidential", "legal_sensitive"];

export const EDGE_RELATIONS = [
  "supersedes",
  "relates_to",
  "part_of",
  "follows",
  "blocks",
  "caused_by",
  "references",
  "touches",
  "duplicate_of",
  "derived_from"
];

export const CORE_SLOTS = ["identity", "preferences", "active_projects", "notes"];

export const SNAPSHOT_STATUSES = ["active", "paused", "done", "archived"];
