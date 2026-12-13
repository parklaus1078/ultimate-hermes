import { LIFE_ARCHIVE_ADMIN_SCOPE, LIFE_ARCHIVE_SCOPES, type AuthenticatedClient } from "./auth0.js";

/** The authenticated caller of a tool. Stamped server-side on every write. */
export type Principal = {
  /** Auth0 subject (`sub`), or 'local-cli' for stdio / CLI use. */
  subject: string;
  /** OAuth client id (azp / client_id) when known. */
  clientId: string | null;
  /** X-Hermes-Request-Id of the HTTP request, when there is one. */
  requestId: string | null;
  scopes: string[];
};

export type ToolContext = { principal?: Principal };

/** What writes store under metadata.auth (never caller-controlled). */
export type AuthStamp = { sub: string; clientId: string | null; requestId: string | null };

export function principalFromClient(client: AuthenticatedClient | undefined | null, requestId: string | null): Principal | undefined {
  if (!client) return undefined;
  const clientId = client.authInfo?.clientId || client.keyId || null;
  return {
    subject: client.subject,
    clientId: clientId ? clientId.slice(0, 200) : null,
    requestId: requestId ? requestId.slice(0, 200) : null,
    scopes: [...client.scopes]
  };
}

/** Principal for stdio MCP and the local CLI (the operator owns the database credentials). */
export function localPrincipal(): Principal {
  return { subject: "local-cli", clientId: null, requestId: null, scopes: [...LIFE_ARCHIVE_SCOPES] };
}

export function localContext(): ToolContext {
  return { principal: localPrincipal() };
}

export function isAdmin(ctx?: ToolContext): boolean {
  return Boolean(ctx?.principal?.scopes.includes(LIFE_ARCHIVE_ADMIN_SCOPE));
}

export function authStamp(ctx?: ToolContext): AuthStamp | null {
  const principal = ctx?.principal;
  if (!principal) return null;
  return { sub: principal.subject, clientId: principal.clientId, requestId: principal.requestId };
}

/** Reads the request id that auditAuthenticatedRequest put on the response. */
export function requestIdFromHeader(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}
