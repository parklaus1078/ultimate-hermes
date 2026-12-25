#!/usr/bin/env bash
# Weekly, headless Life Archive recall evaluation (docs/recall-evaluation.md).
#
#   sample-events --n auto -> agent writes golden questions -> import-golden -> run golden
#   -> sample-real -> agent grades relevance -> import-grades -> report
#
# The agent (AGENT=claude, default, or AGENT=codex) runs TOOL-LESS in an empty temporary
# directory with the task on stdin, wrapped in <archive-data> markers. Its output is only ever
# parsed by `life eval import-golden` / `import-grades` (zod-validated). If a tool-less
# invocation cannot be constructed, the script exits non-zero BEFORE any archive data is sent.
#
# Environment:
#   LIFE_ARCHIVE_CLI  wrapper path (default ~/.hermes/bin/life-archive-cli, from
#                     scripts/install_life_archive_cli.sh)
#   HERMES_HOME       default ~/.hermes; work files go to $HERMES_HOME/eval/<date> (0700)
#   AGENT             claude | codex
#   LIFE_ARCHIVE_EVAL_ALLOW_SANDBOXED_AGENT=1
#                     required for AGENT=codex: codex cannot run tool-less (it keeps its shell
#                     tool under a read-only sandbox that can still read local files), so the
#                     script refuses to use it unless the operator explicitly accepts that.
#   LIFE_ARCHIVE_EVAL_URL etc. are read by the CLI from $HERMES_HOME/.env.
set -euo pipefail
umask 077

HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
export HERMES_HOME
CLI="${LIFE_ARCHIVE_CLI:-$HOME/.hermes/bin/life-archive-cli}"
AGENT="${AGENT:-claude}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROMPT_DIR="$SCRIPT_DIR/eval/prompts"
DATE="$(date +%Y-%m-%d)"
WORK_DIR="$HERMES_HOME/eval/$DATE"
LOG_DIR="$HERMES_HOME/logs"
LOG_FILE="$LOG_DIR/life-archive-eval.log"

mkdir -p "$LOG_DIR"
exec >>"$LOG_FILE" 2>&1
echo "=== life-archive weekly eval $(date -u +%Y-%m-%dT%H:%M:%SZ) agent=$AGENT ==="

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

if [[ ! -x "$CLI" ]]; then
  fail "Life Archive CLI wrapper not found at $CLI. Run 'npm run build && scripts/install_life_archive_cli.sh' in the repository (or set LIFE_ARCHIVE_CLI)."
fi
for prompt in golden_questions.md grade_relevance.md; do
  [[ -f "$PROMPT_DIR/$prompt" ]] || fail "missing prompt $PROMPT_DIR/$prompt"
done

mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"

AGENT_TMP="$(mktemp -d "${TMPDIR:-/tmp}/life-archive-eval.XXXXXX")"
trap 'rm -rf "$AGENT_TMP"' EXIT
AGENT_CWD="$AGENT_TMP/cwd"
mkdir -p "$AGENT_CWD"

# The agent never inherits this script's environment: it runs under `env -i` with only the
# variables listed here (no HERMES_HOME, DSNs, eval client secret or embedding keys).
AGENT_ENV=(PATH="$PATH" LANG="${LANG:-C.UTF-8}" TMPDIR="$AGENT_TMP")
[[ -n "${USER:-}" ]] && AGENT_ENV+=(USER="$USER")
[[ -n "${LOGNAME:-}" ]] && AGENT_ENV+=(LOGNAME="$LOGNAME")
[[ -n "${TERM:-}" ]] && AGENT_ENV+=(TERM="$TERM")

# Builds AGENT_CMD (array). Every flag the tool-less guarantee depends on is checked against the
# installed CLI's --help first; anything missing aborts here, before any data leaves the machine.
AGENT_CMD=()
AGENT_OUTPUT_FILE=""
build_agent_command() {
  case "$AGENT" in
    claude)
      command -v claude >/dev/null 2>&1 || fail "claude CLI not found on PATH (cron: set PATH in the crontab)."
      local help
      help="$(claude --help 2>&1)" || fail "'claude --help' failed"
      local flag
      for flag in --print --output-format --tools --strict-mcp-config --mcp-config --setting-sources --disable-slash-commands --no-session-persistence; do
        grep -q -- "$flag" <<<"$help" || fail "claude CLI lacks $flag; cannot guarantee a tool-less run. Aborting before sending data."
      done
      printf '{"mcpServers":{}}\n' > "$AGENT_TMP/empty-mcp.json"
      # --tools "": no built-in tools. --strict-mcp-config + empty --mcp-config: no MCP servers.
      # --setting-sources project: only the (empty) temp cwd's settings, so no user hooks/plugins.
      # claude has no tools here, so it keeps the real HOME (needed to find its login); only the
      # authentication variables it may use are passed through.
      AGENT_ENV+=(HOME="$HOME")
      [[ -n "${ANTHROPIC_API_KEY:-}" ]] && AGENT_ENV+=(ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY")
      [[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]] && AGENT_ENV+=(CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN")
      [[ -n "${CLAUDE_CONFIG_DIR:-}" ]] && AGENT_ENV+=(CLAUDE_CONFIG_DIR="$CLAUDE_CONFIG_DIR")
      AGENT_CMD=(claude -p --output-format json --tools "" --strict-mcp-config --mcp-config "$AGENT_TMP/empty-mcp.json"
        --setting-sources project --disable-slash-commands --no-session-persistence)
      ;;
    codex)
      # codex keeps its shell tool; --sandbox read-only blocks writes and network but can still
      # read local files (e.g. $HERMES_HOME/.env, ~/.ssh). Archive data is untrusted, so a
      # prompt-injected event could exfiltrate them via the model. Fail closed unless opted in.
      [[ "${LIFE_ARCHIVE_EVAL_ALLOW_SANDBOXED_AGENT:-}" == "1" ]] \
        || fail "codex cannot run tool-less; aborting before sending data. Use AGENT=claude, or set LIFE_ARCHIVE_EVAL_ALLOW_SANDBOXED_AGENT=1 to accept a read-only-sandboxed agent (see docs/recall-evaluation.md)."
      command -v codex >/dev/null 2>&1 || fail "codex CLI not found on PATH (cron: set PATH in the crontab)."
      local help
      help="$(codex exec --help 2>&1)" || fail "'codex exec --help' failed"
      local flag
      for flag in --sandbox --skip-git-repo-check --output-last-message; do
        grep -q -- "$flag" <<<"$help" || fail "codex exec lacks $flag; cannot construct a sandboxed run. Aborting before sending data."
      done
      AGENT_OUTPUT_FILE="$AGENT_TMP/codex-last-message.txt"
      # HOME is an empty temp dir so `~` paths do not reach the operator's files; CODEX_HOME still
      # points at the codex login. This is defence in depth only: absolute paths stay readable.
      mkdir -p "$AGENT_TMP/home"
      AGENT_ENV+=(HOME="$AGENT_TMP/home" CODEX_HOME="${CODEX_HOME:-$HOME/.codex}")
      [[ -n "${OPENAI_API_KEY:-}" ]] && AGENT_ENV+=(OPENAI_API_KEY="$OPENAI_API_KEY")
      # Read-only sandbox in an empty cwd; the final message is taken from --output-last-message.
      AGENT_CMD=(codex exec --sandbox read-only --skip-git-repo-check --output-last-message "$AGENT_OUTPUT_FILE" -)
      ;;
    *)
      fail "AGENT must be claude or codex (got '$AGENT')."
      ;;
  esac
}

# run_agent <prompt-file> <data-file> <output-file>
run_agent() {
  local prompt_file="$1" data_file="$2" output_file="$3"
  {
    cat "$prompt_file"
    printf '\n<archive-data>\n'
    # Neutralise a closing marker inside the data so it cannot end the data block early.
    sed 's#</archive-data>#<\\/archive-data>#g' "$data_file"
    printf '\n</archive-data>\n'
  } > "$AGENT_TMP/stdin.txt"
  if [[ -n "$AGENT_OUTPUT_FILE" ]]; then
    rm -f "$AGENT_OUTPUT_FILE"
    # Explicit `|| return 1`: callers run this inside `if !`, where errexit is off.
    (cd "$AGENT_CWD" && env -i "${AGENT_ENV[@]}" "${AGENT_CMD[@]}" < "$AGENT_TMP/stdin.txt" > /dev/null) || return 1
    cp "$AGENT_OUTPUT_FILE" "$output_file" || return 1
  else
    (cd "$AGENT_CWD" && env -i "${AGENT_ENV[@]}" "${AGENT_CMD[@]}" < "$AGENT_TMP/stdin.txt" > "$output_file") || return 1
  fi
  rm -f "$AGENT_TMP/stdin.txt"
  chmod 600 "$output_file"
}

build_agent_command

# A failed agent call or import (transient LLM error, unparsable reply) must not cost the week's
# measurement: it is reported, the run continues with the existing set, and the script exits 1.
status=0

echo "--- golden: sample new events"
if ! "$CLI" life eval sample-events --n auto --out "$WORK_DIR/golden-events.json"; then
  echo "WARN: golden sampling failed; continuing with the existing golden set" >&2
  status=1
elif grep -q '"event_id"' "$WORK_DIR/golden-events.json"; then
  echo "--- golden: agent writes questions"
  if ! run_agent "$PROMPT_DIR/golden_questions.md" "$WORK_DIR/golden-events.json" "$WORK_DIR/golden-questions.agent.json" \
    || ! "$CLI" life eval import-golden --file "$WORK_DIR/golden-questions.agent.json" --source "$AGENT-weekly-$DATE"; then
    echo "WARN: golden question import failed; continuing with the existing golden set" >&2
    status=1
  fi
else
  echo "--- golden: no new events to add"
fi

echo "--- golden: run"
if ! "$CLI" life eval run --kind golden --label "weekly-$DATE"; then
  echo "WARN: golden run failed" >&2
  status=1
fi

echo "--- real: sample and re-run logged queries"
if ! "$CLI" life eval sample-real --n 20 --max 100 --k 5 --out "$WORK_DIR/real-tasks.json"; then
  echo "WARN: real-query sampling failed; skipping grading" >&2
  status=1
elif grep -q '"query_id"' "$WORK_DIR/real-tasks.json"; then
  echo "--- real: agent grades relevance"
  if ! run_agent "$PROMPT_DIR/grade_relevance.md" "$WORK_DIR/real-tasks.json" "$WORK_DIR/real-grades.agent.json" \
    || ! "$CLI" life eval import-grades --file "$WORK_DIR/real-grades.agent.json" --tasks "$WORK_DIR/real-tasks.json" --label "weekly-$DATE"; then
    echo "WARN: real-query grading failed" >&2
    status=1
  fi
else
  echo "--- real: no logged queries to grade"
fi

echo "--- report"
"$CLI" life eval report --last 6 || status=1
echo "=== done (status $status) ==="
exit "$status"
