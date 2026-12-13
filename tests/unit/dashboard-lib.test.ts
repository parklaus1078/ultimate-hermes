// Browser helpers of the dashboard (plain ES modules, loaded here by file URL) and a source scan
// of src/dashboard/static for HTML-parsing sinks.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const staticDir = fileURLToPath(new URL("../../src/dashboard/static/", import.meta.url));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function load(relative: string): Promise<any> {
  return import(pathToFileURL(path.join(staticDir, "assets", relative)).href);
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

describe("escape.js", () => {
  it("escapes HTML-significant characters", async () => {
    const { escapeHtml } = await load("lib/escape.js");
    expect(escapeHtml(`<img src=x onerror="alert('x')">&`)).toBe("&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;");
    expect(escapeHtml(null)).toBe("");
  });

  it("accepts only absolute http(s) URLs without credentials as links", async () => {
    const { safeHttpUrl } = await load("lib/escape.js");
    expect(safeHttpUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeHttpUrl("http://example.com")).toBe("http://example.com/");
    for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", " javascript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd", "/relative", "drive://file/1", "https://user:pw@example.com/", "vbscript:x", "", null, 42]) {
      expect(safeHttpUrl(bad)).toBeNull();
    }
  });

  it("truncates by code points and cleans download names", async () => {
    const { truncate, safeFilename, formatBytes, formatCount } = await load("lib/escape.js");
    expect(truncate("프로젝트 회의록", 4)).toBe("프로젝…");
    expect(truncate("short", 10)).toBe("short");
    expect(safeFilename("../../etc/passwd")).toBe("__.._etc_passwd");
    expect(safeFilename("a\u0000b<c>.pdf")).toBe("a_b_c_.pdf");
    expect(safeFilename("", "fallback")).toBe("fallback");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(20 * 1024 * 1024)).toBe("20 MB");
    expect(formatCount(1234567)).toBe("1,234,567");
  });
});

describe("pkce.js", () => {
  it("matches the RFC 7636 appendix B test vector", async () => {
    const { challengeFor, base64UrlEncode } = await load("lib/pkce.js");
    expect(await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    const verifierBytes = Uint8Array.from([
      116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214, 191, 240, 91, 88, 5, 88, 83,
      132, 141, 121
    ]);
    expect(base64UrlEncode(verifierBytes)).toBe("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
  });

  it("creates valid random verifiers and refuses invalid ones", async () => {
    const { challengeFor, createVerifier, randomUrlSafe } = await load("lib/pkce.js");
    const a = createVerifier();
    const b = createVerifier();
    expect(a).toMatch(/^[A-Za-z0-9\-_]{43,128}$/);
    expect(a).not.toBe(b);
    expect(randomUrlSafe(32)).toHaveLength(43);
    await expect(challengeFor("short")).rejects.toThrow(/verifier/);
    await expect(challengeFor(`${"a".repeat(43)} `)).rejects.toThrow(/verifier/);
  });
});

describe("sniff.js", () => {
  it("recognises only PNG, JPEG, WebP and GIF by magic bytes", async () => {
    const { sniffImageType } = await load("lib/sniff.js");
    expect(sniffImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("image/png");
    expect(sniffImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(new TextEncoder().encode("GIF89a...."))).toBe("image/gif");
    expect(sniffImageType(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "))).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode("<!doctype html><html>"))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode("%PDF-1.7"))).toBeNull();
    expect(sniffImageType(new Uint8Array(0))).toBeNull();
  });
});

describe("graphLayout.js", () => {
  const nodes = [
    { id: "c", kind: "checkpoint", occurredAt: "2026-12-03T00:00:00Z" },
    { id: "a", kind: "ticket", occurredAt: "2026-12-01T00:00:00Z" },
    { id: "b", kind: "decision", occurredAt: "2026-12-02T00:00:00Z" },
    { id: "d", kind: "mystery", occurredAt: "2026-12-02T00:00:00Z" },
    { id: "e", kind: "ticket", occurredAt: "2026-12-04T00:00:00Z" }
  ];
  const edges = [
    { id: "e2", fromId: "e", toId: "a", relation: "supersedes" },
    { id: "e1", fromId: "c", toId: "a", relation: "touches" },
    { id: "e3", fromId: "c", toId: "zzz", relation: "touches" }
  ];

  it("is deterministic whatever the input order", async () => {
    const { layoutGraph } = await load("lib/graphLayout.js");
    const first = layoutGraph(nodes, edges);
    const second = layoutGraph([...nodes].reverse(), [...edges].reverse());
    expect(second).toEqual(first);
    expect(JSON.stringify(layoutGraph(nodes, edges))).toBe(JSON.stringify(first));
  });

  it("orders nodes by time, lanes by kind, dashes supersedes and drops dangling edges", async () => {
    const { layoutGraph, GRAPH_LANES } = await load("lib/graphLayout.js");
    const layout = layoutGraph(nodes, edges);
    expect(layout.nodes.map((node: { id: string }) => node.id)).toEqual(["a", "b", "d", "c", "e"]);
    const xs = layout.nodes.map((node: { x: number }) => node.x);
    expect([...xs].sort((p, q) => p - q)).toEqual(xs);
    const lane = (kind: string) => layout.lanes.find((item: { kind: string }) => item.kind === kind).y;
    const byId = new Map(layout.nodes.map((node: { id: string }) => [node.id, node]));
    expect(Math.abs((byId.get("a") as { y: number }).y - lane("ticket"))).toBeLessThanOrEqual(12);
    expect((byId.get("d") as { kind: string }).kind).toBe("other");
    expect(GRAPH_LANES).toEqual(["ticket", "checkpoint", "decision", "other"]);
    expect(layout.edges.map((edge: { id: string }) => edge.id)).toEqual(["e1", "e2"]);
    expect(layout.edges.find((edge: { id: string }) => edge.id === "e2").dashed).toBe(true);
    expect(layout.edges.find((edge: { id: string }) => edge.id === "e1").dashed).toBe(false);
    expect(layout.width).toBeGreaterThanOrEqual(640);
  });

  it("handles an empty graph", async () => {
    const { layoutGraph } = await load("lib/graphLayout.js");
    const layout = layoutGraph([], []);
    expect(layout.nodes).toEqual([]);
    expect(layout.edges).toEqual([]);
    expect(layout.width).toBe(640);
  });
});

describe("dom.js URL checks", () => {
  it("accepts only same-document, same-origin, blob, image data and http(s) URLs", async () => {
    const { isSafeAttributeUrl } = await load("lib/dom.js");
    for (const ok of ["#/events/x", "/dashboard/assets/a.css", "blob:https://x/1", "data:image/png;base64,AA", "https://example.com"]) {
      expect(isSafeAttributeUrl(ok)).toBe(true);
    }
    for (const bad of ["javascript:alert(1)", "//evil.example/x", "data:text/html,x", "data:image/svg+xml,<svg/>", "vbscript:x"]) {
      expect(isSafeAttributeUrl(bad)).toBe(false);
    }
  });
});

describe("dashboard source scan", () => {
  it("never uses HTML-parsing sinks, eval or string timers", async () => {
    const files = (await walk(staticDir)).filter((file) => /\.(js|html|css)$/.test(file));
    expect(files.length).toBeGreaterThan(10);
    const forbidden = [
      /innerHTML/,
      /outerHTML/,
      /insertAdjacentHTML/,
      /document\.write/,
      /\beval\s*\(/,
      /new\s+Function\s*\(/,
      /setTimeout\s*\(\s*["'`]/,
      /setInterval\s*\(\s*["'`]/,
      /createContextualFragment/,
      /DOMParser/,
      /srcdoc/i,
      /\.style\.cssText/,
      /setAttribute\(\s*["']style["']/
    ];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      for (const pattern of forbidden) {
        if (file.endsWith("dom.js") && pattern.source === "srcdoc") continue; // the refusal list names it
        expect({ file: path.relative(staticDir, file), match: pattern.test(text) }).toEqual({ file: path.relative(staticDir, file), match: false });
      }
    }
  });

  it("loads nothing from another origin", async () => {
    const files = (await walk(staticDir)).filter((file) => /\.(js|html|css)$/.test(file));
    for (const file of files) {
      const text = await readFile(file, "utf8");
      expect(text).not.toMatch(/\bimport\s[^;]*from\s+["']https?:/);
      expect(text).not.toMatch(/@import\s+url\(\s*["']?https?:/);
      expect(text).not.toMatch(/<(script|link)[^>]+(src|href)=["']https?:/i);
    }
  });
});

describe("write actions (P12)", () => {
  it("offers exactly the server's enumerations in the write forms", async () => {
    const values = await load("lib/values.js");
    const schemas = await import("../../src/remote/schemas.js");
    expect(values.EVENT_TYPES).toEqual([...schemas.eventTypeValues]);
    expect(values.SENSITIVITIES).toEqual([...schemas.sensitivityValues]);
    expect(values.EDGE_RELATIONS).toEqual([...schemas.edgeRelationValues]);
    expect(values.CORE_SLOTS).toEqual([...schemas.coreSlotValues]);
    expect(values.SNAPSHOT_STATUSES).toEqual([...schemas.snapshotStatusSchemaValues]);
  });

  it("keeps the write token separate: write scopes only for the step-up, idle timeout, writes only to /api/v1/admin", async () => {
    const auth = await readFile(path.join(staticDir, "assets", "auth.js"), "utf8");
    expect(auth).toContain('purpose === "write" ? config.writeScopes : config.scopes');
    expect(auth).toMatch(/WRITE_IDLE_MS = 10 \* 60_000/);
    expect(auth).not.toMatch(/localStorage/);
    expect(auth).not.toMatch(/h\(\s*["']iframe|createElement\(\s*["']iframe/i);
    // Tokens are never written to sessionStorage; only codes / verifiers for the round trip.
    expect(auth).not.toMatch(/sessionStorage\.setItem\([^)]*[Tt]oken/);
    const api = await readFile(path.join(staticDir, "assets", "api.js"), "utf8");
    expect(api).toContain('path.startsWith("/api/v1/admin/")');
    expect(api).toMatch(/clearWriteToken\(\)/);
    // GET requests keep using the read token only.
    const requestFn = api.slice(api.indexOf("async function request("), api.indexOf("/** GET with query"));
    expect(requestFn).not.toContain("getWriteToken");
  });

  it("gets write access before a write form is filled in, and asks before any redirect on save", async () => {
    const viewsDir = path.join(staticDir, "assets", "views");
    for (const name of await readdir(viewsDir)) {
      const source = await readFile(path.join(viewsDir, name), "utf8");
      const writes = (source.match(/\bapi(Write|Upload)\(/g) ?? []).length;
      if (writes === 0) continue;
      // Every write call site is preceded by a requireWriteAccess check in its handler.
      expect({ name, guards: (source.match(/requireWriteAccess\(/g) ?? []).length >= writes }).toEqual({ name, guards: true });
    }
    // Forms with typed text are gated before input (writeGate / writeAccessPrompt) and kept alive.
    for (const [view, gate] of [
      ["eventDetail", 'writeGate("event-edit"'],
      ["eventDetail", 'writeGate("edge-add"'],
      ["coreMemory", 'writeAccessPrompt("core-memory-save"'],
      ["upload", 'writeAccessPrompt("upload"']
    ]) {
      expect(await readFile(path.join(viewsDir, `${view}.js`), "utf8")).toContain(gate);
    }
    const write = await readFile(path.join(viewsDir, "write.js"), "utf8");
    expect(write).toMatch(/addEventListener\("input", \(\) => touchWriteToken\(\)\)/);
    expect(write).toContain("unsaved text in this form will be lost");
  });

  it("touchWriteToken never revives a missing write token", async () => {
    const auth = await load("auth.js");
    expect(auth.hasWriteToken()).toBe(false);
    auth.touchWriteToken();
    expect(auth.hasWriteToken()).toBe(false);
  });

  it("routes the write views and hides nothing behind innerHTML", async () => {
    const app = await readFile(path.join(staticDir, "assets", "app.js"), "utf8");
    for (const route of ["duplicates", "entities", "core-memory", "upload", "audit"]) expect(app).toContain(`"${route}"`);
    for (const view of ["duplicates", "entities", "coreMemory", "upload", "auditLog", "write"]) {
      const source = await readFile(path.join(staticDir, "assets", "views", `${view}.js`), "utf8");
      expect(source.length).toBeGreaterThan(100);
    }
  });
});
