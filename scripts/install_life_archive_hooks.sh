#!/usr/bin/env bash
# Prints the Claude Code hook snippet for Life Archive checkpoints (PreCompact / SessionEnd call
# `life checkpoint --from-hook` through the absolute CLI wrapper; SessionStart prints the core
# memory through the same wrapper and a reminder to call context_pack). With --write
# <settings.json> the snippet is merged into that file
# (existing hooks are kept, identical commands are not added twice, a .bak copy is written).
#
#   scripts/install_life_archive_hooks.sh
#   scripts/install_life_archive_hooks.sh --write ~/.claude/settings.json
#
# Hooks run with the project as cwd, so the wrapper reads HERMES_RUNTIME_DATABASE_URL from
# $HERMES_HOME/.env (default ~/.hermes/.env) only; it sets LIFE_ARCHIVE_SKIP_CWD_DOTENV=1, so no
# .env in the current directory (the project's or this repository's) is loaded.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
WRAPPER="$HERMES_HOME/bin/life-archive-cli"
EXAMPLE="$ROOT_DIR/examples/hooks/claude-code/settings.json"
TARGET=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --write)
      [[ $# -ge 2 ]] || { echo "--write needs a settings.json path" >&2; exit 2; }
      TARGET="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,13p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ ! -x "$WRAPPER" ]]; then
  echo "CLI wrapper not found at $WRAPPER; installing it first." >&2
  HERMES_HOME="$HERMES_HOME" "$ROOT_DIR/scripts/install_life_archive_cli.sh" >&2
fi

if [[ "$WRAPPER" == *"'"* ]]; then
  echo "Refusing to write hooks for a wrapper path containing a single quote: $WRAPPER" >&2
  exit 1
fi

EXAMPLE="$EXAMPLE" WRAPPER="$WRAPPER" TARGET="$TARGET" node --input-type=module - <<'NODE'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const { EXAMPLE, WRAPPER, TARGET } = process.env;
// Single-quoted so a home directory with spaces still works as one shell word.
const snippet = JSON.parse(readFileSync(EXAMPLE, "utf8").replaceAll("__LIFE_ARCHIVE_CLI__", `'${WRAPPER}'`));

if (!TARGET) {
  process.stdout.write(`${JSON.stringify(snippet, null, 2)}\n`);
  process.exit(0);
}

const settings = existsSync(TARGET) ? JSON.parse(readFileSync(TARGET, "utf8") || "{}") : {};
if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`${TARGET} is not a JSON object`);
settings.hooks ??= {};
const commandsOf = (groups) => new Set((groups ?? []).flatMap((group) => (group.hooks ?? []).map((hook) => hook.command)));
let added = 0;
for (const [event, groups] of Object.entries(snippet.hooks)) {
  const existing = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
  const present = commandsOf(existing);
  for (const group of groups) {
    if (group.hooks.every((hook) => present.has(hook.command))) continue;
    existing.push(group);
    added += 1;
  }
  settings.hooks[event] = existing;
}
if (added === 0 && existsSync(TARGET)) {
  process.stdout.write(`Life Archive hooks are already present in ${TARGET}\n`);
  process.exit(0);
}
mkdirSync(path.dirname(TARGET), { recursive: true });
let mode = 0o600;
if (existsSync(TARGET)) {
  mode = statSync(TARGET).mode & 0o777;
  copyFileSync(TARGET, `${TARGET}.bak.${Date.now()}`);
}
const tmp = `${TARGET}.tmp.${process.pid}`;
writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode });
renameSync(tmp, TARGET);
process.stdout.write(`Merged ${added} Life Archive hook group(s) into ${TARGET}\n`);
NODE

if [[ -z "$TARGET" ]]; then
  echo "Add the snippet above to ~/.claude/settings.json (or a project's .claude/settings.json)," >&2
  echo "or re-run with: $0 --write ~/.claude/settings.json" >&2
fi
echo "Reminder: put HERMES_RUNTIME_DATABASE_URL into $HERMES_HOME/.env (chmod 600). Hook errors go to $HERMES_HOME/logs/life-archive-hook.log." >&2
