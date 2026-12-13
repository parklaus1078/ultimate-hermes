import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DriveFileTooLargeError, GoogleApiClient } from "../../src/adapters/google/client.js";
import { GOOGLE_DRIVE_IMPORT_SCOPES, GOOGLE_SCOPES, GoogleOAuthClient } from "../../src/adapters/google/oauth.js";
import { driveImport, runDriveAuth } from "../../src/cli/commands/life-files.js";
import { loadConfig } from "../../src/config/env.js";
import { MemorySecretStore } from "../../src/secrets/memory-secret-store.js";

const originalEnv = { ...process.env };
const NOW = 1_800_000_000;
const FILE_ID = "1AbCdEfGhIjKlMnOp_-x";

async function secretStore(token?: Record<string, unknown>) {
  const config = loadConfig();
  const store = new MemorySecretStore();
  await store.set(config.keychain.googleClient.service, config.keychain.googleClient.clientIdAccount, "client-id.apps.googleusercontent.com");
  await store.set(config.keychain.googleClient.service, config.keychain.googleClient.clientSecretAccount, "client-secret-value");
  if (token) await store.set(config.keychain.googleDriveToken.service, config.keychain.googleDriveToken.account, JSON.stringify(token));
  return store;
}

const validToken = { access_token: "ya29.valid", refresh_token: "1//refresh", expires_in: 3_600, obtained_at: NOW - 60 };

function streamOf(chunks: number, chunkSize: number, pulled: { count: number }) {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled.count >= chunks) {
        controller.close();
        return;
      }
      pulled.count += 1;
      controller.enqueue(new Uint8Array(chunkSize).fill(65));
    }
  });
}

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function fetchRouter(handler: Handler) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url, init });
    return handler(url, init);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

describe.sequential("Google Drive import", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_UPLOAD_MAX_BYTES;
    process.env.HERMES_SECRET_STORE = "env";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("validates the file id before any request and encodes it", async () => {
    const { fetchImpl, calls } = fetchRouter(() => new Response("{}"));
    const client = new GoogleApiClient(await secretStore(validToken), { fetchImpl, now: () => NOW, tokenEntry: loadConfig().keychain.googleDriveToken });
    await expect(client.getDriveFile("../../etc")).rejects.toThrow(/Invalid Google Drive file id/);
    await expect(client.getDriveFile("short")).rejects.toThrow(/Invalid Google Drive file id/);
    await expect(driveImport("a/b?c=d&x=1234", { title: "t" })).rejects.toThrow(/Invalid Google Drive file id/);
    expect(calls).toEqual([]);
    const ok = fetchRouter(() => new Response(JSON.stringify({ id: FILE_ID, name: "n", mimeType: "application/pdf" })));
    const okClient = new GoogleApiClient(await secretStore(validToken), { fetchImpl: ok.fetchImpl, now: () => NOW, tokenEntry: loadConfig().keychain.googleDriveToken });
    await okClient.getDriveFile(FILE_ID);
    expect(ok.calls[0]!.url.pathname).toBe(`/drive/v3/files/${FILE_ID}`);
    expect(ok.calls[0]!.url.searchParams.get("fields")).toBe("id,name,mimeType,size,md5Checksum,modifiedTime,webViewLink");
    expect((ok.calls[0]!.init!.headers as Record<string, string>).authorization).toBe("Bearer ya29.valid");
  });

  it("rejects a declared size over the upload limit before downloading", async () => {
    process.env.HERMES_UPLOAD_MAX_BYTES = "1024";
    const { fetchImpl, calls } = fetchRouter(() => new Response(JSON.stringify({ id: FILE_ID, name: "big.pdf", mimeType: "application/pdf", size: "5000" })));
    const ingest = vi.fn();
    await expect(
      driveImport(FILE_ID, { title: "Big" }, { secretStore: await secretStore(validToken), oauthOptions: { fetchImpl, now: () => NOW }, ingest })
    ).rejects.toThrow(/5000 bytes; the upload limit is 1024/);
    expect(calls).toHaveLength(1);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("aborts a streamed download as soon as it passes the limit", async () => {
    const pulled = { count: 0 };
    const { fetchImpl } = fetchRouter(() => new Response(streamOf(1_000, 512, pulled)));
    const client = new GoogleApiClient(await secretStore(validToken), { fetchImpl, now: () => NOW, tokenEntry: loadConfig().keychain.googleDriveToken });
    await expect(client.downloadDriveFile(FILE_ID, "application/pdf", 2_000)).rejects.toBeInstanceOf(DriveFileTooLargeError);
    expect(pulled.count).toBeLessThan(10);
    const declared = fetchRouter(() => new Response("x", { headers: { "content-length": "999999" } }));
    const declaredClient = new GoogleApiClient(await secretStore(validToken), { fetchImpl: declared.fetchImpl, now: () => NOW, tokenEntry: loadConfig().keychain.googleDriveToken });
    await expect(declaredClient.downloadDriveFile(FILE_ID, "application/pdf", 2_000)).rejects.toBeInstanceOf(DriveFileTooLargeError);
  });

  it("downloads binary files with alt=media and exports Google-native documents as PDF", async () => {
    const { fetchImpl, calls } = fetchRouter(() => new Response(new Uint8Array([37, 80, 68, 70])));
    const client = new GoogleApiClient(await secretStore(validToken), { fetchImpl, now: () => NOW, tokenEntry: loadConfig().keychain.googleDriveToken });
    expect(await client.downloadDriveFile(FILE_ID, "application/pdf", 1_000)).toEqual({ bytes: new Uint8Array([37, 80, 68, 70]), mime: "application/pdf" });
    expect(calls[0]!.url.searchParams.get("alt")).toBe("media");
    const native = await client.downloadDriveFile(FILE_ID, "application/vnd.google-apps.document", 1_000);
    expect(native.mime).toBe("application/pdf");
    expect(calls[1]!.url.pathname).toBe(`/drive/v3/files/${FILE_ID}/export`);
    expect(calls[1]!.url.searchParams.get("mimeType")).toBe("application/pdf");
  });

  it("refreshes an expired token with grant_type=refresh_token and persists it (refresh_token kept, obtained_at set)", async () => {
    const store = await secretStore({ access_token: "ya29.old", refresh_token: "1//refresh", expires_in: 3_600, obtained_at: NOW - 4_000 });
    const { fetchImpl, calls } = fetchRouter((url) =>
      url.hostname === "oauth2.googleapis.com"
        ? new Response(JSON.stringify({ access_token: "ya29.new", expires_in: 3_600, token_type: "Bearer" }))
        : new Response("{}")
    );
    const oauth = new GoogleOAuthClient(store, { fetchImpl, now: () => NOW });
    const entry = loadConfig().keychain.googleDriveToken;
    expect(await oauth.accessToken({ tokenEntry: entry })).toBe("ya29.new");
    const body = new URLSearchParams(String(calls[0]!.init!.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("1//refresh");
    expect(JSON.parse((await store.get(entry.service, entry.account))!)).toMatchObject({ access_token: "ya29.new", refresh_token: "1//refresh", obtained_at: NOW });
    // A still-valid token is used without a request.
    expect(await oauth.accessToken({ tokenEntry: entry })).toBe("ya29.new");
    expect(calls).toHaveLength(1);
  });

  it("token errors carry the status only, never the response body", async () => {
    const store = await secretStore({ access_token: "ya29.old", refresh_token: "1//refresh", expires_in: 10, obtained_at: NOW - 4_000 });
    const { fetchImpl } = fetchRouter(() => new Response('{"error":"invalid_grant","secret":"leaky"}', { status: 400 }));
    const oauth = new GoogleOAuthClient(store, { fetchImpl, now: () => NOW });
    const error = await oauth.accessToken({ tokenEntry: loadConfig().keychain.googleDriveToken }).catch((caught: Error) => caught);
    expect((error as Error).message).toBe("Google token refresh failed: 400");
    const exchange = await oauth.exchangeCode("code", "http://127.0.0.1:1/callback").catch((caught: Error) => caught);
    expect((exchange as Error).message).toBe("Google token exchange failed: 400");
  });

  it("drive-import ingests with kind google_drive, the webViewLink, the file id and metadata.drive", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4 exported");
    const { fetchImpl } = fetchRouter((url) =>
      url.pathname.endsWith("/export")
        ? new Response(pdf)
        : new Response(JSON.stringify({ id: FILE_ID, name: "Roadmap", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-01T00:00:00Z", webViewLink: "https://docs.google.com/document/d/x/edit" }))
    );
    const ingest = vi.fn().mockResolvedValue({ event: { id: "life_evt_d" } });
    const result = await driveImport(FILE_ID, { title: "Roadmap", project: "Hermes" }, { secretStore: await secretStore(validToken), oauthOptions: { fetchImpl, now: () => NOW }, ingest });
    expect(result).toMatchObject({ ok: true, event: { id: "life_evt_d" } });
    const [input, ctx, options] = ingest.mock.calls[0]!;
    expect(input).toMatchObject({
      bytes: pdf,
      mime: "application/pdf",
      filename: "Roadmap.pdf",
      kind: "google_drive",
      sourceUri: "https://docs.google.com/document/d/x/edit",
      externalId: FILE_ID,
      newEvent: { title: "Roadmap", project: "Hermes" },
      metadata: { drive: { modifiedTime: "2026-12-01T00:00:00Z", md5Checksum: null, name: "Roadmap", exportedFrom: "application/vnd.google-apps.document" } }
    });
    expect(ctx).toMatchObject({ principal: { subject: "local-cli" } });
    expect(options).toMatchObject({ extractInline: true });
  });

  describe("drive-auth loopback flow", () => {
    it("requests only drive.readonly, checks the state and stores the token with obtained_at", async () => {
      const store = await secretStore();
      const tokenCalls: URLSearchParams[] = [];
      const { fetchImpl } = fetchRouter((_url, init) => {
        tokenCalls.push(new URLSearchParams(String(init?.body)));
        return new Response(JSON.stringify({ access_token: "ya29.fresh", refresh_token: "1//r", expires_in: 3_599, scope: GOOGLE_DRIVE_IMPORT_SCOPES[0] }));
      });
      const logged: string[] = [];
      const flow = runDriveAuth({
        secretStore: store,
        oauthOptions: { fetchImpl, now: () => NOW, tokenUrl: "https://fake-token.example.com/token" },
        open: false,
        onUrl: (url) => logged.push(url),
        timeoutMs: 5_000
      });
      await vi.waitFor(() => expect(logged).toHaveLength(1));
      const consent = new URL(logged[0]!);
      expect(consent.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.readonly");
      expect(consent.searchParams.get("include_granted_scopes")).toBe("true");
      const redirect = new URL(consent.searchParams.get("redirect_uri")!);
      expect(redirect.hostname).toBe("127.0.0.1");
      const state = consent.searchParams.get("state")!;
      expect(state).toMatch(/^[0-9a-f]{48}$/);
      const callback = await fetch(`${redirect.toString()}?code=auth-code&state=${state}`);
      expect(callback.status).toBe(200);
      expect(await flow).toEqual({ stored: true, scopes: GOOGLE_DRIVE_IMPORT_SCOPES, tokenEntry: loadConfig().keychain.googleDriveToken });
      expect(tokenCalls[0]!.get("code")).toBe("auth-code");
      expect(tokenCalls[0]!.get("redirect_uri")).toBe(redirect.toString());
      expect(tokenCalls[0]!.get("grant_type")).toBe("authorization_code");
      const entry = loadConfig().keychain.googleDriveToken;
      expect(JSON.parse((await store.get(entry.service, entry.account))!)).toMatchObject({ access_token: "ya29.fresh", obtained_at: NOW });
      // The general Google token entry is untouched and GOOGLE_SCOPES is unchanged.
      const general = loadConfig().keychain.googleToken;
      expect(await store.get(general.service, general.account)).toBeNull();
      expect(GOOGLE_SCOPES).not.toContain(GOOGLE_DRIVE_IMPORT_SCOPES[0]);
      // The listener is closed.
      await expect(fetch(`${redirect.toString()}?code=x&state=${state}`)).rejects.toThrow();
    });

    it("rejects a callback with the wrong state and never exchanges the code", async () => {
      const store = await secretStore();
      const { fetchImpl, calls } = fetchRouter(() => new Response("{}"));
      const logged: string[] = [];
      const flow = runDriveAuth({ secretStore: store, oauthOptions: { fetchImpl, now: () => NOW }, open: false, onUrl: (url) => logged.push(url), timeoutMs: 5_000 });
      const rejection = expect(flow).rejects.toThrow(/state mismatch/);
      await vi.waitFor(() => expect(logged).toHaveLength(1));
      const redirect = new URL(new URL(logged[0]!).searchParams.get("redirect_uri")!);
      const callback = await fetch(`${redirect.toString()}?code=stolen&state=wrong`);
      expect(callback.status).toBe(400);
      await rejection;
      expect(calls).toEqual([]);
      const entry = loadConfig().keychain.googleDriveToken;
      expect(await store.get(entry.service, entry.account)).toBeNull();
    });

    it("times out when no callback arrives", async () => {
      const flow = runDriveAuth({ secretStore: await secretStore(), open: false, onUrl: () => {}, timeoutMs: 50 });
      await expect(flow).rejects.toThrow(/timed out/);
    });
  });
});
