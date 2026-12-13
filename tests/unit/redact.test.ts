import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { containsSecret, redactSecrets } from "../../src/remote/redact.js";

type RedactionCase = { name: string; input: string; expected: string; redacted: boolean };

const fixture = JSON.parse(await readFile(new URL("../fixtures/redaction_cases.json", import.meta.url), "utf8")) as { cases: RedactionCase[] };

describe("redactSecrets (shared fixture with hermes_plugins/life_archive/redact.py)", () => {
  it("has cases for every detector", () => {
    const kinds = new Set(fixture.cases.flatMap((item) => [...item.expected.matchAll(/\[REDACTED:([a-z_]+)\]/g)].map((match) => match[1])));
    expect([...kinds].sort()).toEqual(
      ["anthropic_key", "aws_access_key", "aws_secret", "bearer", "db_password", "github_token", "jwt", "openai_key", "pem", "secret", "slack_token"].sort()
    );
  });

  for (const item of fixture.cases) {
    it(item.name, () => {
      expect(redactSecrets(item.input)).toEqual({ text: item.expected, redacted: item.redacted });
      expect(containsSecret(item.input)).toBe(item.redacted);
    });
  }

  it("is idempotent and stateless across calls (global regexes)", () => {
    const text = "a sk-proj-AbCdEfGhIjKlMnOpQrStUvWx123456 b sk-proj-ZyXwVuTsRqPoNmLkJiHgFeDc654321";
    const once = redactSecrets(text);
    expect(once.text).toBe("a [REDACTED:openai_key] b [REDACTED:openai_key]");
    expect(redactSecrets(once.text)).toEqual({ text: once.text, redacted: false });
    expect(containsSecret(text)).toBe(true);
    expect(containsSecret(text)).toBe(true);
  });
});
