import type { SecretStore } from "../../secrets/secret-store.js";
import { GoogleOAuthClient, type GoogleOAuthOptions, type TokenEntry } from "./oauth.js";

/** Drive file ids accepted by `life drive-import`. */
export const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;

const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";

export type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  webViewLink?: string;
};

/** The Drive response exceeded the byte limit (aborted while streaming). */
export class DriveFileTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The Drive file exceeds the upload limit of ${maxBytes} bytes.`);
    this.name = "DriveFileTooLargeError";
  }
}

/** Google-native documents (Docs, Sheets, Slides, ...) are exported, not downloaded. */
export function isGoogleNativeMime(mimeType: string): boolean {
  return mimeType.startsWith("application/vnd.google-apps.");
}

export function assertDriveFileId(fileId: string): string {
  if (!DRIVE_FILE_ID_PATTERN.test(fileId)) throw new Error("Invalid Google Drive file id (expected 10-200 characters of A-Z a-z 0-9 _ -).");
  return fileId;
}

export class GoogleApiClient {
  private readonly oauth: GoogleOAuthClient;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenEntry?: TokenEntry;

  constructor(secretStore: SecretStore, options: GoogleOAuthOptions & { tokenEntry?: TokenEntry } = {}) {
    this.oauth = new GoogleOAuthClient(secretStore, options);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.tokenEntry = options.tokenEntry;
  }

  private async authorizedFetch(url: string, init: { signal?: AbortSignal } = {}): Promise<Response> {
    const token = await this.oauth.accessToken({ tokenEntry: this.tokenEntry });
    try {
      return await this.fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: init.signal });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new Error("Google API request failed: network error");
    }
  }

  private async request<T>(url: string): Promise<T> {
    const response = await this.authorizedFetch(url);
    // Status only: Google error bodies can echo request details.
    if (!response.ok) throw new Error(`Google API failed: ${response.status}`);
    return await response.json() as T;
  }

  async listCalendarEvents(calendarId = "primary", maxResults = 10): Promise<unknown> {
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("orderBy", "startTime");
    url.searchParams.set("timeMin", new Date().toISOString());
    url.searchParams.set("maxResults", String(maxResults));
    return this.request(url.toString());
  }

  async listDriveFiles(pageSize = 10): Promise<unknown> {
    const url = new URL(DRIVE_FILES_URL);
    url.searchParams.set("pageSize", String(pageSize));
    url.searchParams.set("fields", "files(id,name,mimeType,modifiedTime,webViewLink)");
    return this.request(url.toString());
  }

  /** Metadata of one Drive file (id, name, mimeType, size, md5Checksum, modifiedTime, webViewLink). */
  async getDriveFile(fileId: string): Promise<DriveFile> {
    const url = new URL(`${DRIVE_FILES_URL}/${encodeURIComponent(assertDriveFileId(fileId))}`);
    url.searchParams.set("fields", "id,name,mimeType,size,md5Checksum,modifiedTime,webViewLink");
    url.searchParams.set("supportsAllDrives", "true");
    return this.request<DriveFile>(url.toString());
  }

  /**
   * Downloads a Drive file (alt=media) or exports a Google-native document as PDF, reading the
   * stream and aborting as soon as more than maxBytes arrived. Returns the bytes and their mime.
   */
  async downloadDriveFile(fileId: string, mimeType: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string }> {
    const id = encodeURIComponent(assertDriveFileId(fileId));
    const native = isGoogleNativeMime(mimeType);
    const url = new URL(native ? `${DRIVE_FILES_URL}/${id}/export` : `${DRIVE_FILES_URL}/${id}`);
    if (native) url.searchParams.set("mimeType", "application/pdf");
    else {
      url.searchParams.set("alt", "media");
      url.searchParams.set("supportsAllDrives", "true");
    }
    const controller = new AbortController();
    const response = await this.authorizedFetch(url.toString(), { signal: controller.signal });
    if (!response.ok) throw new Error(`Google Drive download failed: ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort();
      throw new DriveFileTooLargeError(maxBytes);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.abort();
          throw new DriveFileTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes, mime: native ? "application/pdf" : mimeType };
  }

  async listGmailMessages(maxResults = 10): Promise<unknown> {
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    url.searchParams.set("maxResults", String(maxResults));
    return this.request(url.toString());
  }
}
