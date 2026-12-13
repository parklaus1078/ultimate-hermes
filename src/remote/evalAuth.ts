// Auth0 client-credentials token for the weekly evaluation run through the deployed service.
// The secret is never logged and never appears in an error message (nor does the response body).
import { createSecretStore, type SecretStore } from "../secrets/index.js";

export const EVAL_SECRET_SERVICE = "life-archive-eval";
export const EVAL_CLIENT_ID_ENV = "LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_ID";
export const EVAL_CLIENT_SECRET_ENV = "LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET";

export type ClientCredentialsRequest = {
  issuer: string;
  audience: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
};

export async function fetchClientCredentialsToken(
  request: ClientCredentialsRequest,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const issuer = request.issuer.endsWith("/") ? request.issuer : `${request.issuer}/`;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: request.clientId,
    client_secret: request.clientSecret,
    audience: request.audience,
    scope: request.scope ?? "memory:read"
  });
  let response: Response;
  try {
    response = await fetchImpl(`${issuer}oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body
    });
  } catch {
    throw new Error("Auth0 token request failed: network error");
  }
  if (!response.ok) throw new Error(`Auth0 token request failed: HTTP ${response.status}`);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Auth0 token request failed: invalid JSON response");
  }
  const token = payload && typeof payload === "object" ? (payload as { access_token?: unknown }).access_token : undefined;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Auth0 token request failed: no access_token in response");
  }
  return token;
}

/** Client id/secret from env, falling back to the secret store (service 'life-archive-eval'). */
export async function resolveEvalClientCredentials(
  store: SecretStore = createSecretStore()
): Promise<{ clientId: string; clientSecret: string }> {
  const clientId = process.env[EVAL_CLIENT_ID_ENV]?.trim() || (await store.get(EVAL_SECRET_SERVICE, "client_id"));
  const clientSecret = process.env[EVAL_CLIENT_SECRET_ENV]?.trim() || (await store.get(EVAL_SECRET_SERVICE, "client_secret"));
  if (!clientId || !clientSecret) {
    throw new Error(
      `Missing evaluation client credentials: set ${EVAL_CLIENT_ID_ENV} and ${EVAL_CLIENT_SECRET_ENV} in $HERMES_HOME/.env or store them under secret service '${EVAL_SECRET_SERVICE}' (accounts client_id, client_secret).`
    );
  }
  return { clientId, clientSecret };
}
