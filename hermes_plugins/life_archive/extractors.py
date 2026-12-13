from __future__ import annotations

import re
from typing import Any


_DURABLE_PATTERNS = [
    re.compile(r"\bremember\b|\bdecided\b|\bagreed\b|\bchose\b|\bblocked\b|\bincident\b|\broot cause\b", re.I),
    re.compile(r"기억|결정|합의|선택|블로커|막힘|장애|원인|분쟁|법적", re.I),
]


def should_capture_turn(text: str) -> bool:
    if not text or len(text.strip()) < 12:
        return False
    return any(pattern.search(text) for pattern in _DURABLE_PATTERNS)


def infer_event_type(text: str) -> str:
    lowered = text.lower()
    if "legal" in lowered or "dispute" in lowered or "법적" in text or "분쟁" in text:
        return "legal"
    if "incident" in lowered or "root cause" in lowered or "장애" in text or "원인" in text:
        return "incident"
    if "decided" in lowered or "agreed" in lowered or "결정" in text or "합의" in text:
        return "decision"
    if "project" in lowered or "프로젝트" in text:
        return "project_update"
    return "communication"


def infer_sensitivity(text: str) -> str:
    lowered = text.lower()
    if "legal" in lowered or "dispute" in lowered or "contract" in lowered or "법적" in text or "분쟁" in text:
        return "legal_sensitive"
    if "confidential" in lowered or "secret" in lowered or "비밀" in text:
        return "confidential"
    return "personal"


def summarize_text(text: str, *, limit: int = 240) -> str:
    compact = re.sub(r"\s+", " ", text).strip()
    if len(compact) <= limit:
        return compact
    return compact[: limit - 12].rstrip() + " [truncated]"


def extract_session_events(messages: list[dict[str, Any]], *, max_events: int = 12) -> list[dict[str, str]]:
    captures: list[dict[str, str]] = []
    for msg in messages:
        if msg.get("role") != "user":
            continue
        content = msg.get("content", "")
        if not isinstance(content, str):
            continue
        if not should_capture_turn(content):
            continue
        captures.append(
            {
                "type": infer_event_type(content),
                "sensitivity": infer_sensitivity(content),
                "title": summarize_text(content, limit=120),
                "summary": summarize_text(content),
                "body": content[:8000],
            }
        )
        if len(captures) >= max_events:
            break
    return captures



# --- Session checkpoints (mirrors src/remote/checkpoints.ts and checkpointFromTranscript) ---

CHECKPOINT_GOAL_MAX = 500
CHECKPOINT_STATE_MAX = 3000
CHECKPOINT_NEXT_STEPS_MAX = 10
CHECKPOINT_BODY_MAX = 20000
# No \b (it differs between Python and JavaScript for Hangul); same pattern as NEXT_STEP_LINE.
_NEXT_STEP_LINE = re.compile(r"^[ \t]*(?:[-*][ \t]*|\d+[.)][ \t]*)?\**(?:(?:next|todo)(?![A-Za-z0-9_])|다음)", re.I | re.A)

_LIST_ITEM_LINE = re.compile(r"^[ \t]*(?:[-*•][ \t]+|\d+[.)][ \t]+)(.*\S)")


def _extract_next_steps(text: str, limit: int = CHECKPOINT_NEXT_STEPS_MAX) -> list[str]:
    """Mirror of life-checkpoint.ts extractNextSteps: a matching header line ('다음 단계:') is
    replaced by the list items under it (up to a blank or non-list line)."""
    lines = text.splitlines()
    steps: list[str] = []
    index = 0
    while index < len(lines) and len(steps) < limit:
        line = lines[index]
        if _NEXT_STEP_LINE.search(line):
            header = line.strip().rstrip("*").rstrip()
            if header.endswith(":") or header.endswith("："):
                while index + 1 < len(lines) and len(steps) < limit:
                    item = _LIST_ITEM_LINE.match(lines[index + 1])
                    if not item:
                        break
                    steps.append(item.group(1).strip()[:1000])
                    index += 1
            else:
                steps.append(line.strip()[:1000])
        index += 1
    return steps


def _message_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") in {"text", "input_text", "output_text"} and isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif isinstance(block, str):
                parts.append(block)
        return "\n".join(parts).strip()
    return ""


def render_checkpoint_body(
    *,
    goal: str,
    state: str,
    decisions: list[str] | None = None,
    rejected: list[str] | None = None,
    open_questions: list[str] | None = None,
    next_steps: list[str] | None = None,
) -> str:
    """Port of renderCheckpointBody: Markdown sections, empty ones omitted, capped at 20000."""
    lines = ["## Goal", goal, "", "## State", state, ""]
    for heading, items in (
        ("Decisions", decisions),
        ("Tried and rejected", rejected),
        ("Open questions", open_questions),
        ("Next steps", next_steps),
    ):
        if items:
            lines.append(f"## {heading}")
            lines.extend(f"- {item}" for item in items)
            lines.append("")
    body = "\n".join(lines).strip()
    marker = "\n[truncated]"
    return body if len(body) <= CHECKPOINT_BODY_MAX else body[: CHECKPOINT_BODY_MAX - len(marker)] + marker


def build_checkpoint(messages: list[dict[str, Any]], *, project: str = "") -> dict[str, Any] | None:
    """Mechanical checkpoint from session messages (pure): goal = first user text (<= 500),
    state = last assistant text (<= 3000), next steps = lines of the last assistant text that
    start with next / todo / 다음, or the list under such a header line (max 10). The full texts pass through redact_secrets before
    they are cut. Returns None when there is neither a user nor an assistant text."""
    from .redact import redact_secrets

    goal = ""
    last_assistant = ""
    for msg in messages or []:
        if not isinstance(msg, dict):
            continue
        role = msg.get("role")
        text = _message_text(msg.get("content"))
        if not text:
            continue
        if role == "user" and not goal:
            goal = text
        elif role == "assistant":
            last_assistant = text
    if not goal and not last_assistant:
        return None
    # Redact the whole texts before cutting them: a secret that crosses a cut (e.g. a PEM block
    # whose END line falls past the state limit) would no longer be recognised afterwards.
    goal, goal_redacted = redact_secrets(goal)
    last_assistant, state_redacted = redact_secrets(last_assistant)
    redacted = goal_redacted or state_redacted
    clean_steps = _extract_next_steps(last_assistant)
    goal = goal[:CHECKPOINT_GOAL_MAX] or "(no user message in this session)"
    state = last_assistant[:CHECKPOINT_STATE_MAX] or "(no assistant reply in this session)"

    project = (project or "").strip()[:200]
    title = f"Checkpoint: {project or 'session'} - {goal[:80]}"
    summary = f"Goal: {goal[:300]}" + (f" Next: {clean_steps[0][:300]}" if clean_steps else "")
    return {
        "project": project,
        "goal": goal,
        "state": state,
        "next_steps": clean_steps,
        "redacted": redacted,
        "title": title,
        "summary": summary,
        "body": render_checkpoint_body(goal=goal, state=state, next_steps=clean_steps),
    }
