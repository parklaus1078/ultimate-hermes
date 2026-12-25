// Secret redaction for text that is stored without a human in the loop (hook checkpoints built
// from transcripts). Mirrored by hermes_plugins/life_archive/redact.py; both are asserted
// against tests/fixtures/redaction_cases.json, so keep the patterns identical.
//
// Patterns avoid \b, \w and \s on purpose: their Unicode behaviour differs between JavaScript and
// Python (a Hangul letter is a word character in Python but not in JavaScript).

type Detector = {
  kind: string;
  pattern: RegExp;
  /** Index of the group to replace; the rest of the match is kept. 0 = whole match. */
  group: number;
};

const NOT_ALNUM_BEFORE = "(?<![A-Za-z0-9_])";

/** Order matters: wider patterns (PEM, bearer header, JWT) run before token-shaped ones. */
// Complete PEM blocks (BEGIN X ... END X, body at most PEM_MAX_BODY characters) are replaced by
// redactPemBlocks before the detectors run: a linear scan over precomputed END positions instead of
// a lazy backreferenced regex, which cost ~PEM_MAX_BODY steps per unmatched BEGIN header.
const DETECTORS: readonly Detector[] = [
  // A private key whose END line is missing (text cut to length, pasted half): hide everything to the end.
  { kind: "pem", pattern: /-----BEGIN [A-Z0-9 ]{0,60}PRIVATE KEY-----[\s\S]*/g, group: 0 },
  {
    kind: "bearer",
    pattern: new RegExp(`${NOT_ALNUM_BEFORE}(authorization["']?[ \\t]*[:=][ \\t]*["']?(?:bearer|basic)[ \\t]+)([A-Za-z0-9._~+/=-]{8,})`, "gi"),
    group: 2
  },
  { kind: "jwt", pattern: new RegExp(`${NOT_ALNUM_BEFORE}eyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]+`, "g"), group: 0 },
  { kind: "anthropic_key", pattern: new RegExp(`${NOT_ALNUM_BEFORE}sk-ant-[A-Za-z0-9_-]{10,}`, "g"), group: 0 },
  { kind: "openai_key", pattern: new RegExp(`${NOT_ALNUM_BEFORE}sk-[A-Za-z0-9_-]{16,}`, "g"), group: 0 },
  { kind: "github_token", pattern: new RegExp(`${NOT_ALNUM_BEFORE}(?:gh[po]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`, "g"), group: 0 },
  { kind: "slack_token", pattern: new RegExp(`${NOT_ALNUM_BEFORE}xox[bap]-[A-Za-z0-9-]{10,}`, "g"), group: 0 },
  { kind: "aws_access_key", pattern: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, group: 0 },
  {
    kind: "aws_secret",
    pattern: /(aws_secret[A-Za-z_]*["']?[ \t]*[:=][ \t]*["']?)([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi,
    group: 2
  },
  // Any scheme://user:password@ URL (postgres, mysql, redis, mongodb, amqp, https, ...), also with an
  // empty user (redis://:password@host). The password
  // runs up to the LAST '@' before whitespace, so a password containing '@' is fully hidden; both
  // runs are bounded so a long line of URL prefixes stays linear.
  { kind: "db_password", pattern: /([a-z][a-z0-9+.-]{1,20}:\/\/[^:/@ \t\r\n]{0,256}:)([^ \t\r\n]{1,1024})(@)/gi, group: 2 },
  {
    kind: "secret",
    pattern: /((?:key|secret|token|password|passwd|api[_-]?key)["']?[ \t]*[:=][ \t]*["']?)([A-Za-z0-9+/=_.~-]{20,})/gi,
    group: 2
  }
];

export type RedactionResult = { text: string; redacted: boolean };

const PEM_MAX_BODY = 20_000;
const PEM_MARKER = "[REDACTED:pem]";

/**
 * Same result as /-----BEGIN ([A-Z0-9 ]{1,60})-----[\s\S]{0,20000}?-----END \1-----/g: each BEGIN
 * header is closed by the first END line with the same label that starts at most PEM_MAX_BODY
 * characters after the header. Linear in the text length.
 */
function redactPemBlocks(text: string): RedactionResult {
  if (!text.includes("-----BEGIN ")) return { text, redacted: false };
  const ends = new Map<string, number[]>();
  // Every END start, overlapping ones included ('-----END A-----END B-----' holds two).
  const end = /-----END ([A-Z0-9 ]{1,60})-----/g;
  for (let found = end.exec(text); found !== null; found = end.exec(text)) {
    const list = ends.get(found[1]!) ?? [];
    list.push(found.index);
    ends.set(found[1]!, list);
    end.lastIndex = found.index + 1;
  }
  const cursors = new Map<string, number>();
  const begin = /-----BEGIN ([A-Z0-9 ]{1,60})-----/g;
  let out = "";
  let copied = 0;
  let redacted = false;
  let match: RegExpExecArray | null;
  while ((match = begin.exec(text)) !== null) {
    const label = match[1]!;
    const bodyStart = match.index + match[0].length;
    const list = ends.get(label);
    let cursor = cursors.get(label) ?? 0;
    while (list && cursor < list.length && list[cursor]! < bodyStart) cursor += 1;
    cursors.set(label, cursor);
    if (list && cursor < list.length && list[cursor]! - bodyStart <= PEM_MAX_BODY) {
      out += text.slice(copied, match.index) + PEM_MARKER;
      copied = list[cursor]! + `-----END ${label}-----`.length;
      begin.lastIndex = copied;
      redacted = true;
    } else {
      begin.lastIndex = match.index + 1;
    }
  }
  return redacted ? { text: out + text.slice(copied), redacted } : { text, redacted: false };
}

/** Replaces secrets with `[REDACTED:<kind>]`. Text without secrets is returned unchanged. */
export function redactSecrets(text: string): RedactionResult {
  const pem = redactPemBlocks(text);
  let out = pem.text;
  let redacted = pem.redacted;
  for (const detector of DETECTORS) {
    out = out.replace(detector.pattern, (...match: unknown[]) => {
      redacted = true;
      const marker = `[REDACTED:${detector.kind}]`;
      if (detector.group === 0) return marker;
      const groups = match.slice(1, -2) as Array<string | undefined>;
      return groups.map((value, index) => (index + 1 === detector.group ? marker : value ?? "")).join("");
    });
  }
  return { text: out, redacted };
}

/** True when any detector of redactSecrets matches. */
export function containsSecret(text: string): boolean {
  return redactSecrets(text).redacted;
}
