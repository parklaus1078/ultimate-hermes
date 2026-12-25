# Codex CLI and Life Archive checkpoints

Codex CLI has no pre-compaction or session-end hook, so nothing writes a checkpoint
mechanically. Checkpoints come from the model:

1. Connect Codex to the Life Archive MCP server (see the README, "Connect Codex CLI").
2. The server's `instructions` (sent in the MCP `initialize` result) tell the model to call
   `context_pack` at the start of a session and `save_checkpoint` before the conversation ends,
   before compaction, or when you pause. Saying "checkpoint" or "save where we are" also works.
3. Grant the client `memory:write` and set `HERMES_ALLOW_REMOTE_WRITES=true` on the server,
   otherwise `save_checkpoint` is refused.

## Optional: notify script

Codex can run a program after each agent turn (`notify` in `~/.codex/config.toml`). The payload
is a turn summary, not a transcript, and the program runs on every turn, so it is not a good
checkpoint trigger. If you still want a mechanical record, call the absolute CLI wrapper from a
small script and pass explicit values. Never use a bare `hermes` command: a Hermes Agent install
can shadow it.

```sh
#!/bin/sh
# ~/.codex/life-archive-notify.sh - Codex passes the payload JSON as the last argument.
# Payload keys used here (`thread-id`, `last-assistant-message`) follow the Codex notify
# documentation at the time of writing; check them against your Codex version.
payload="$1"
project="$(basename "$PWD")"
fields="$(printf '%s' "$payload" | node -e '
let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
  try { const p = JSON.parse(s);
    process.stdout.write(String(p["thread-id"] || "") + "\n" + String(p["last-assistant-message"] || "").slice(0, 3000));
  } catch {}
});')"
session="$(printf '%s\n' "$fields" | head -n 1)"
summary="$(printf '%s\n' "$fields" | tail -n +2)"
[ -n "$summary" ] || exit 0
# With --session, each turn supersedes the previous checkpoint of the same thread and project.
"$HOME/.hermes/bin/life-archive-cli" life checkpoint \
  --project "$project" --goal "Codex session in $project" --state "$summary" \
  ${session:+--session "codex:$session"} --sensitivity confidential >/dev/null 2>&1 || true
```

```toml
# ~/.codex/config.toml
notify = ["/bin/sh", "/Users/you/.codex/life-archive-notify.sh"]
```

The wrapper is installed by `scripts/install_life_archive_cli.sh` and reads
`HERMES_RUNTIME_DATABASE_URL` from `~/.hermes/.env` only (it never loads a `.env` from the
directory Codex runs in). `life checkpoint` redacts secrets it
recognises before storing anything; see [docs/capture-triggers.md](../../../docs/capture-triggers.md).
