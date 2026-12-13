# Checkpoints and capture triggers

Improvement 4 of [improvements.md](./improvements.md): a session handoff only works if the state
of the work was written down. Recall cannot return what was never captured: the approach that was
tried and rejected, a half-made decision, the next step.

## Checkpoint events

A checkpoint is an ordinary append-only `life_events` row with `type = 'checkpoint'` and
`source_kind = 'checkpoint'`. It holds:

| Field | Where |
| --- | --- |
| goal, state, decisions, rejected (tried and rejected, with reason), openQuestions, nextSteps, touched | `metadata.checkpoint` (full) and the Markdown `body` (sections Goal, State, Decisions, Tried and rejected, Open questions, Next steps; empty sections are omitted; capped at 20000 characters) |
| project | `metadata.project` |
| what wrote it | `metadata.trigger`: `mcp`, `cli`, `PreCompact`, `SessionEnd`, `pre_compress`, `session_end` |
| whether secrets were removed | `metadata.redacted: true` when redaction changed anything |

Title: `Checkpoint: <project> - <goal, 80 chars>`. Summary: `Goal: ... Next: <first next step>`.
Checkpoints are never content-deduplicated: each one is a state node of a session.

Edges written in the same transaction (see the README, "Edges and version chains"):

- **`supersedes`** the newest head checkpoint of the **same `sessionId` and project** (project
  compared case-insensitively). A session therefore has one current checkpoint; older ones stay in
  the history (`include_history`).
- otherwise **`follows`** the project's newest head checkpoint (from an earlier session), so
  sessions form a chain.
- **`touches`** each id in `touched` (tickets, documents, decisions the session worked on). An
  unknown id fails the whole checkpoint (MCP error; the CLI exits non-zero) and nothing is written.
- **`part_of`** the project's newest head event of type `project` whose `metadata.project` or title
  equals the project name, if there is one.

If two writers supersede the same predecessor at the same moment, the loser is retried exactly
once in a new transaction, which then supersedes the winner.

## What is automatic where

| Client | Trigger | How |
| --- | --- | --- |
| Any MCP client (ChatGPT, Claude, Codex, ...) | the model | The server sends `instructions` in the MCP `initialize` result: call `core_memory` once and `context_pack` at session start (context_pack also includes the core memory), `update_core_memory` with scope project when a project's status changes, `capture_event` right away for decisions, rejected approaches, commitments, state changes, incidents and durable facts, `save_checkpoint` before the conversation ends, before compaction, or when the user pauses. Nothing is enforced; it depends on the model following them. |
| Claude Code | `PreCompact`, `SessionEnd` hooks | `life checkpoint --from-hook` builds a mechanical checkpoint from the transcript (below). A `SessionStart` hook prints the core memory (`life core-memory show --markdown --max-chars 4000`, framed as stored notes; Claude Code adds hook stdout to the session context), then a one-line reminder to call `context_pack`. A failed read prints only the reminder. |
| Codex CLI | none | No pre-compaction or session-end hook; rely on the server instructions. An optional `notify` script is described in [examples/hooks/codex/README.md](../examples/hooks/codex/README.md). |
| Hermes Agent (native `life_archive` plugin) | `on_pre_compress`, `on_session_end` | The plugin writes a checkpoint from the session messages (type `checkpoint`, `confidential`, redacted), `touches` the events it extracted in the same session and supersedes the session's previous checkpoint. |

## `life checkpoint`

```bash
npm run cli -- life checkpoint --project ultimate-hermes --goal "Ship P04" \
  --state "Hooks merged, docs pending" --next "Write docs" --decision "Use PreCompact + SessionEnd" \
  --session my-session-1
```

Options: `--project`, `--goal`, `--state` (required without `--from-hook`), `--next` and
`--decision` (repeatable), `--session`, `--sensitivity` (default `personal`; `confidential` with
`--from-hook`). Goal, state and items are redacted before storing.

`--from-hook` reads one JSON object from stdin (`session_id`, `transcript_path`, `cwd`,
`hook_event_name`, as Claude Code sends it):

- project = the last path component of `cwd`; session = `session_id`; trigger = `hook_event_name`.
- The transcript is read only when it resolves (realpath) to a regular `.jsonl` file under your
  home directory and is at most 50 MB; otherwise it is skipped with a note in the log. Only the
  first 200 and the last 400 lines are read.
- goal = the first user message (500 characters), state = the last assistant message (3000),
  next steps = lines of the last assistant message that start with `next`, `todo` or `다음`
  (up to 10). A matching line that is only a header (ends with `:`, e.g. `다음 단계:` or
  `**Next steps:**`) is replaced by the bullet or numbered items right below it (up to the first
  blank or non-list line), without their list markers.
- Sensitivity defaults to **`confidential`** and every text passes through the redactor.
- The command **always exits 0**, gives up after 20 seconds, prints nothing, and appends JSON lines
  (`checkpoint_saved`, `transcript_skipped`, `transcript_empty`, `hook_input_invalid`,
  `hook_failed`, `hook_timeout`) to
  `$HERMES_HOME/logs/life-archive-hook.log` (default `~/.hermes/logs/`). Error lines contain the
  error name and a redacted, truncated message, never the transcript.

### Limits of mechanical checkpoints

A hook checkpoint is a heuristic excerpt, not a summary: the "goal" is whatever you typed first,
the "state" is the last assistant reply, and decisions, rejected approaches and open questions
are empty. Prefer `save_checkpoint` from the model, which can fill every field. The hook is the
safety net for sessions that end or compact before the model saves one. A model
`save_checkpoint` and a later hook checkpoint supersede each other only when the model passed the
same `sessionId` and the same project name as the hook (the hook uses the client's session id and
the cwd directory name). Otherwise they stay separate checkpoints: with the same project name the
hook checkpoint `follows` the model's, with a different one they form separate project chains.

## Redaction

`src/remote/redact.ts` (Python port `hermes_plugins/life_archive/redact.py`, shared cases in
`tests/fixtures/redaction_cases.json`) replaces with `[REDACTED:<kind>]`: PEM blocks (a private
key without its END line hides everything after BEGIN),
`Authorization: Bearer <token>`, JWTs, `sk-` / `sk-ant-` / `ghp_` / `gho_` / `github_pat_` /
`xoxb-` / `xoxa-` / `xoxp-` tokens, AWS access key ids and 40-character secrets after
`aws_secret...`, the password part of `scheme://user:pass@` URLs (also with an empty user, as in
`redis://:pass@host`), and runs of 20 or more
hex/base64 characters after `key`, `secret`, `token`, `password`, `passwd` or `api_key` followed
by `=` or `:`. Transcript texts are redacted in full before they are cut to the goal / state
limits, so a secret that crosses a cut is still found. PEM blocks are found with a linear scan, so
a hostile text full of unterminated BEGIN lines does not slow the hook down. `capture_event` (MCP,
REST and the Hermes plugin) runs the same redactor on title, summary and body and reports
`redacted: true`. It is a best-effort filter for unattended writes, not a guarantee: short or
unusual secrets pass through. Do not paste secrets into sessions that are checkpointed.

## Install

1. Build and install the absolute CLI wrapper (hooks do not run with this repository as cwd):

   ```bash
   npm run build
   scripts/install_life_archive_cli.sh     # writes ~/.hermes/bin/life-archive-cli
   ```

2. Put `HERMES_RUNTIME_DATABASE_URL` (and, if used, `HERMES_EMBEDDING_PROVIDER` /
   `HERMES_EMBEDDING_API_KEY`) into `~/.hermes/.env` and `chmod 600 ~/.hermes/.env`. The wrapper
   sets `LIFE_ARCHIVE_SKIP_CWD_DOTENV=1`, so it never reads a `.env` in the current directory:
   neither this repository's nor that of the project a hook runs in (otherwise a project's own
   `HERMES_RUNTIME_DATABASE_URL` or embedding settings could redirect your checkpoints). Variables
   already set in the hook's environment still take precedence over `~/.hermes/.env`.

3. Print the Claude Code hook snippet, or merge it into a settings file:

   ```bash
   scripts/install_life_archive_hooks.sh
   scripts/install_life_archive_hooks.sh --write ~/.claude/settings.json
   ```

   The snippet comes from [examples/hooks/claude-code/settings.json](../examples/hooks/claude-code/settings.json)
   with `__LIFE_ARCHIVE_CLI__` replaced by the absolute wrapper path. Existing hooks are kept, an
   identical command is not added twice, and a `.bak.<timestamp>` copy is written.

4. Hermes Agent: re-run `scripts/install_life_archive.sh` so the installed plugin gets the
   `on_pre_compress` hook and the checkpoint writer.

Hooks call the CLI as `~/.hermes/bin/life-archive-cli life checkpoint --from-hook`. Never call a
bare `hermes` command from a hook: a Hermes Agent install can shadow it.
