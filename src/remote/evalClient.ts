// MCP client used by `life eval`: evaluation goes through the same MCP path real clients use.
// http  = the deployed service (Auth0, Render, production embeddings);
// stdio = the local checkout's dist/src/mcp/server.js (fallback).
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type EvalTransport = "stdio" | "http";

export type EvalMcpClient = {
  client: Client;
  transport: EvalTransport;
  serverVersion: string | null;
  close: () => Promise<void>;
};

export type EvalRecallHit = {
  id: string;
  title: string;
  summary: string | null;
  sensitivity: string;
};

export type EvalRecallFilters = {
  type?: string;
  sensitivity?: string;
  project?: string;
  /** Entity filter (name or alias) recorded by recall_events since P07. */
  entity?: string;
};

export function stdioServerPath(): string {
  // dist/src/remote/evalClient.js -> dist/src/mcp/server.js
  return fileURLToPath(new URL("../mcp/server.js", import.meta.url));
}

function stringEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value;
  return env;
}

export async function createEvalMcpClient(options: { transport: EvalTransport; url?: string; token?: string }): Promise<EvalMcpClient> {
  const client = new Client({ name: "life-archive-eval", version: "1.0.0" });
  if (options.transport === "http") {
    if (!options.url) throw new Error("The http transport needs --url or LIFE_ARCHIVE_EVAL_URL.");
    if (!options.token) throw new Error("The http transport needs an access token.");
    await client.connect(
      new StreamableHTTPClientTransport(new URL(options.url), {
        requestInit: { headers: { Authorization: `Bearer ${options.token}` } }
      })
    );
  } else {
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [stdioServerPath()], env: stringEnv(), stderr: "inherit" })
    );
  }
  return {
    client,
    transport: options.transport,
    serverVersion: client.getServerVersion()?.version ?? null,
    close: () => client.close()
  };
}

function hitFromResult(item: unknown): EvalRecallHit | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  // recall_events returns { event: {...}, matchKind, score }; accept a flat shape too.
  const event = (record.event && typeof record.event === "object" ? record.event : record) as Record<string, unknown>;
  if (typeof event.id !== "string") return null;
  return {
    id: event.id,
    title: typeof event.title === "string" ? event.title : "",
    summary: typeof event.summary === "string" ? event.summary : null,
    sensitivity: typeof event.sensitivity === "string" ? event.sensitivity : "personal"
  };
}

/** Calls recall_events and returns the ranked hits plus the server's semanticRecall status. */
export async function recallWithStatus(
  client: Client,
  queryText: string,
  k: number,
  sessionId: string,
  filters: EvalRecallFilters = {}
): Promise<{ results: EvalRecallHit[]; semanticRecall: string | null }> {
  const args: Record<string, unknown> = { query: queryText, limit: k, sessionId };
  for (const [key, value] of Object.entries(filters)) if (typeof value === "string" && value) args[key] = value;
  const response = await client.callTool({ name: "recall_events", arguments: args });
  if (response.isError) {
    const text = Array.isArray(response.content)
      ? response.content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join(" ")
      : "";
    throw new Error(`recall_events failed: ${text.slice(0, 300) || "unknown error"}`);
  }
  const structured = (response.structuredContent ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(structured.results) ? structured.results : [];
  return {
    results: raw.map(hitFromResult).filter((hit): hit is EvalRecallHit => hit !== null),
    semanticRecall: typeof structured.semanticRecall === "string" ? structured.semanticRecall : null
  };
}

export async function recallIds(
  client: Client,
  queryText: string,
  k: number,
  sessionId: string,
  filters: EvalRecallFilters = {}
): Promise<EvalRecallHit[]> {
  return (await recallWithStatus(client, queryText, k, sessionId, filters)).results;
}
