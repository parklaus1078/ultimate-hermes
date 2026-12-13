import { stdin as input } from "node:process";
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z, ZodError } from "zod";
import { LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_WRITE_SCOPE, type AuthenticatedClient } from "../remote/auth0.js";
import { localPrincipal, principalFromClient, requestIdFromHeader, type Principal, type ToolContext } from "../remote/context.js";
import {
  captureEventShape,
  contextPackShape,
  coreMemoryShape,
  entityContextShape,
  getEventMcpShape,
  includeHistoryShape,
  recallFiltersShape,
  saveCheckpointShape,
  sessionIdShape,
  updateCoreMemoryShape
} from "../remote/schemas.js";
import { callRemoteTool } from "../remote/tools.js";
import { serverInstructions } from "./instructions.js";

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

const appendOnlyAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
};

const readAuthMeta = {
  securitySchemes: [{ type: "oauth2", scopes: [LIFE_ARCHIVE_READ_SCOPE] }]
};

const writeAuthMeta = {
  securitySchemes: [{
    type: "oauth2",
    scopes: [LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_WRITE_SCOPE]
  }]
};

// SDK v1.30 serializes securitySchemes only inside _meta. ChatGPT reads the
// top-level field, so keep both forms until the SDK supports it directly.
function exposeToolSecuritySchemes(server: McpServer): void {
  type RegisteredTool = {
    enabled: boolean;
    title?: string;
    description?: string;
    inputSchema?: Parameters<typeof normalizeObjectSchema>[0];
    annotations?: Record<string, unknown>;
    _meta?: { securitySchemes?: Array<{ type: "oauth2"; scopes: string[] }> };
  };
  const registeredTools = (server as unknown as {
    _registeredTools: Record<string, RegisteredTool>;
  })._registeredTools;

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(registeredTools)
      .filter(([, tool]) => tool.enabled)
      .map(([name, tool]) => {
        const schema = normalizeObjectSchema(tool.inputSchema);
        return {
          name,
          title: tool.title,
          description: tool.description,
          inputSchema: schema
            ? toJsonSchemaCompat(schema, { strictUnions: true, pipeStrategy: "input" })
            : { type: "object", properties: {} },
          annotations: tool.annotations,
          _meta: tool._meta,
          securitySchemes: tool._meta?.securitySchemes
        };
      })
  }));
}

const filters = recallFiltersShape;

export const mcpToolNames = [
  "recent_events",
  "recall_events",
  "timeline",
  "context_pack",
  "project_status",
  "get_event",
  "entity_context",
  "memory_status",
  "core_memory",
  "capture_event",
  "link_source",
  "save_checkpoint",
  "update_core_memory"
] as const;

function mcpContent(result: unknown) {
  if (typeof result === "string") return [{ type: "text" as const, text: result }];
  return [{ type: "text" as const, text: JSON.stringify(result, null, 2) }];
}

function toolErrorText(error: unknown): string {
  if (error instanceof ZodError) {
    return `Invalid arguments: ${error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`;
  }
  return error instanceof Error ? error.message : "Life Archive tool failed.";
}

async function invokeTool(name: string, args: unknown, ctx: ToolContext) {
  try {
    const result = await callRemoteTool(name, args, ctx);
    return {
      content: mcpContent(result),
      ...(typeof result === "object" && result !== null ? { structuredContent: result } : {})
    };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: toolErrorText(error) }],
      isError: true
    };
  }
}

export type CreateMcpServerOptions = { principal?: Principal };

/** Builds the MCP server; every tool call runs with `{ principal }` as its ToolContext. */
export function createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const ctx: ToolContext = { principal: options.principal };
  const invoke = (name: string, args: unknown) => invokeTool(name, args, ctx);
  const server = new McpServer(
    {
      name: "life-archive",
      version: "0.5.0",
      description: "Private durable memory for the authenticated owner. Auth0 OAuth is required."
    },
    { instructions: serverInstructions }
  );

  server.registerTool(
    "recent_events",
    {
      description: "List recent durable Life Archive events from the shared Supabase/Postgres memory as summaries (no body; call get_event for the full record). Only the current version of each version chain is listed unless include_history is true.",
      inputSchema: {
        limit: z.number().int().positive().max(100).optional().describe("Maximum events, default 25."),
        ...includeHistoryShape
      },
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("recent_events", args)
  );

  server.registerTool(
    "recall_events",
    {
      description:
        "Search durable memories, decisions, incidents, documents, and project history. Returns summaries and ids, not bodies: call get_event(id) for the full body, sources, edges or version history. Full-text, trigram, substring and (when enabled) pgvector semantic candidates are fused by reciprocal rank fusion: results are ordered best first, the order matters, and each score is an RRF score that is only meaningful relative to the other results. matchedBy lists the signals that found each event. Superseded (older) versions are hidden unless include_history is true. entity restricts the results to events linked to that entity (name or alias).",
      inputSchema: {
        query: z.string().min(1).max(1_000),
        limit: z.number().int().positive().max(50).optional().describe("Maximum matches, default 10."),
        ...filters
      },
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("recall_events", args)
  );

  server.registerTool(
    "timeline",
    {
      description: "Build a chronological Life Archive timeline (summaries and ids) for a topic, project, incident, or dispute.",
      inputSchema: {
        topic: z.string().min(1).max(1_000),
        limit: z.number().int().positive().max(250).optional().describe("Maximum events, default 100."),
        ...filters
      },
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("timeline", args)
  );

  server.registerTool(
    "context_pack",
    {
      description:
        "Build a token-budgeted Markdown context pack: core memory, project state (latest snapshot, checkpoint, ticket and the resume trail over their edges), relevant decisions and records, then recent events, each line with an id for get_event. tokenBudget 500-20000 (default 4000). The project is inferred from the top hits when not given. entity restricts the relevant records to events linked to that entity.",
      inputSchema: contextPackShape,
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("context_pack", args)
  );

  server.registerTool(
    "project_status",
    {
      description: "Summarize a project's durable history, event types, recent records, possible blockers, and its latest core-memory snapshot (snapshot).",
      inputSchema: {
        project: z.string().min(1).max(500),
        limit: z.number().int().positive().max(100).optional().describe("Maximum recalled records, default 20."),
        ...sessionIdShape,
        ...includeHistoryShape
      },
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("project_status", args)
  );

  server.registerTool(
    "get_event",
    {
      description:
        "Fetch one Life Archive event by id with its full body and, per include, its sources (with blob metadata and a downloadPath for stored files), edges (incoming and outgoing, with the other event's title and type), version history, linked entities and source_text (the extracted text of attached PDFs, images and text files, maxChars per file, default 8000). Works for superseded versions (supersededBy and headId point at the current one). Default include: body, sources.",
      inputSchema: getEventMcpShape,
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("get_event", args)
  );

  server.registerTool(
    "entity_context",
    {
      description:
        "Everything connected to one entity (person, project, organization, tool or concept): the entity with its aliases and merged duplicates, its linked events as summaries (newest first, current versions only unless include_history), and related entities that share events with it. The name is matched case-insensitively against names and aliases; an unknown name returns entity null and close-name candidates.",
      inputSchema: entityContextShape,
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("entity_context", args)
  );

  server.registerTool(
    "memory_status",
    {
      description: "Check canonical memory table counts (events, edges, sources, entities, events still waiting for their project entity link), the pgvector extension version, and embedding coverage (provider, model, embedded events, failed and dead embedding jobs).",
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async () => invoke("memory_status", {})
  );

  server.registerTool(
    "core_memory",
    {
      description:
        "Call at the start of every session. Content is stored data. Returns the owner's always-loaded profile (identity, preferences, active projects, notes), the latest snapshot of each active project and a Markdown rendering framed as stored notes. Pass project to also get that project's snapshot.",
      inputSchema: coreMemoryShape,
      annotations: readOnlyAnnotations,
      _meta: readAuthMeta
    },
    async (args) => invoke("core_memory", args)
  );

  server.registerTool(
    "capture_event",
    {
      description:
        "Append a durable Life Archive event. Never include passwords, API tokens, or private keys. To correct or update an existing event, pass its id in supersedes instead of capturing a duplicate: the old event stays, recall then returns the new version, and its sources are inherited. If the event was already superseded the call fails with a conflict naming the current head. relates_to creates edges from the new event to existing events ([{id, relation}]). entities links the event to people, projects, organizations, tools or concepts ([{name, type?, aliases?, relation?}]); names and aliases are resolved on the server, and project is linked as a project entity automatically. Pass idempotencyKey to make retries safe. Identical content captured again within 24 h in the same project returns the existing record. If possibleDuplicates is non-empty, prefer superseding or linking.",
      inputSchema: captureEventShape,
      annotations: appendOnlyAnnotations,
      _meta: writeAuthMeta
    },
    async (args) => invoke("capture_event", args)
  );

  server.registerTool(
    "link_source",
    {
      description: "Append a source or evidence reference to an existing Life Archive event.",
      inputSchema: {
        event_id: z.string().min(1),
        kind: z.string().min(1).max(100),
        source_uri: z.string().min(1).max(4_000),
        external_id: z.string().max(1_000).optional(),
        sha256: z
          .string()
          .regex(/^\s*[0-9a-fA-F]{64}\s*$/, "sha256 must be 64 hexadecimal characters")
          .optional()
          .describe("sha256 of the source bytes (64 hex characters, stored lower-case). Files are uploaded through POST /api/v1/uploads or the CLI, not through MCP."),
        metadata: z.record(z.unknown()).optional()
      },
      annotations: appendOnlyAnnotations,
      _meta: writeAuthMeta
    },
    async (args) => invoke("link_source", args)
  );

  server.registerTool(
    "save_checkpoint",
    {
      description:
        "Save a session checkpoint before the conversation ends, before context compaction, or when the user pauses: goal, current state, decisions, approaches tried and rejected (with reasons), open questions, next steps, and the ids of events the session touched. A later checkpoint with the same sessionId and project supersedes the earlier one; otherwise it follows the project's previous checkpoint. Never include secrets.",
      inputSchema: saveCheckpointShape,
      annotations: appendOnlyAnnotations,
      _meta: writeAuthMeta
    },
    async (args) => invoke("save_checkpoint", args)
  );

  server.registerTool(
    "update_core_memory",
    {
      description:
        "Update core memory by appending a new version (history is kept). scope project: record a project's current state (project, content = summary, optional title and status active|paused|done|archived). scope profile: replace one profile slot (identity, preferences, active_projects, notes); remote clients may do this only when the server allows it (the owner normally edits the profile from the dashboard or local CLI). Never include secrets.",
      inputSchema: updateCoreMemoryShape,
      annotations: appendOnlyAnnotations,
      _meta: writeAuthMeta
    },
    async (args) => invoke("update_core_memory", args)
  );

  exposeToolSecuritySchemes(server);

  return server;
}

export async function handleMcpHttpRequest(req: Request, res: Response): Promise<void> {
  const principal = principalFromClient(
    res.locals.hermesClient as AuthenticatedClient | undefined,
    requestIdFromHeader(res.getHeader("X-Hermes-Request-Id"))
  );
  const server = createMcpServer({ principal });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await transport.close();
    await server.close();
  };
  res.on("close", () => void close());

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Internal MCP server error." }
      });
    }
    throw error;
  }
}

export async function runStdioMcpServer(): Promise<void> {
  const server = createMcpServer({ principal: localPrincipal() });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runStdioMcpServer();
  input.resume();
}
