import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchClientCredentialsToken, resolveEvalClientCredentials } from "../../src/remote/evalAuth.js";
import type { SecretStore } from "../../src/secrets/index.js";

const SECRET = "super-secret-client-secret-value";
const originalEnv = { ...process.env };

function spyConsole() {
  return (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {})
  );
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (caught) {
    return caught as Error;
  }
  throw new Error("expected a rejection");
}

function request() {
  return {
    issuer: "https://tenant.example.auth0.com/",
    audience: "https://life-archive.example.com/mcp",
    clientId: "client-123",
    clientSecret: SECRET
  };
}

describe.sequential("evaluation client-credentials auth", () => {
  beforeEach(() => {
    delete process.env.LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_ID;
    delete process.env.LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("posts a form-encoded client_credentials grant to <issuer>oauth/token", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ access_token: "token-abc", token_type: "Bearer" }), { status: 200 })
    );
    await expect(fetchClientCredentialsToken(request())).resolves.toBe("token-abc");
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe("https://tenant.example.auth0.com/oauth/token");
    expect(init?.method).toBe("POST");
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("client_id")).toBe("client-123");
    expect(body.get("client_secret")).toBe(SECRET);
    expect(body.get("audience")).toBe("https://life-archive.example.com/mcp");
    expect(body.get("scope")).toBe("memory:read");
  });

  it("never puts the secret or the response body into errors or console output", async () => {
    const consoleSpies = spyConsole();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "access_denied", error_description: `bad secret ${SECRET}` }), { status: 401 })
    );
    const error = await failure(fetchClientCredentialsToken(request()));
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Auth0 token request failed: HTTP 401");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("access_denied");

    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(`socket closed while sending ${SECRET}`));
    const networkError = await failure(fetchClientCredentialsToken(request()));
    expect(networkError.message).not.toContain(SECRET);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ nope: true }), { status: 200 }));
    const missing = await failure(fetchClientCredentialsToken(request()));
    expect(missing.message).toMatch(/no access_token/);

    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(SECRET);
    }
  });

  it("reads credentials from env, falling back to the secret store", async () => {
    const store: SecretStore = {
      get: vi.fn(async (_service: string, account: string) => (account === "client_id" ? "store-id" : "store-secret")),
      set: vi.fn(),
      delete: vi.fn(),
      describe: () => "test"
    };
    await expect(resolveEvalClientCredentials(store)).resolves.toEqual({ clientId: "store-id", clientSecret: "store-secret" });
    expect(store.get).toHaveBeenCalledWith("life-archive-eval", "client_id");

    process.env.LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_ID = "env-id";
    process.env.LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET = "env-secret";
    await expect(resolveEvalClientCredentials(store)).resolves.toEqual({ clientId: "env-id", clientSecret: "env-secret" });

    const empty: SecretStore = { ...store, get: vi.fn(async () => null) };
    delete process.env.LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET;
    await expect(resolveEvalClientCredentials(empty)).rejects.toThrow(/LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET/);
  });
});
