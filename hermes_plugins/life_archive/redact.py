"""Secret redaction for text stored without a human in the loop (session checkpoints).

Port of src/remote/redact.ts; both are asserted against tests/fixtures/redaction_cases.json, so
keep the patterns identical. The patterns avoid \\b, \\w and \\s (their Unicode behaviour differs
between Python and JavaScript) and use re.ASCII so case-insensitive matching stays ASCII-only.
"""

from __future__ import annotations

import re
from typing import NamedTuple

_NOT_ALNUM_BEFORE = r"(?<![A-Za-z0-9_])"


class _Detector(NamedTuple):
    kind: str
    pattern: re.Pattern[str]
    group: int  # group to replace; 0 = the whole match


_A = re.ASCII
_AI = re.ASCII | re.IGNORECASE

# Complete PEM blocks are replaced by _redact_pem_blocks first (linear; see redact.ts).
# Order matters: wider patterns (PEM, bearer header, JWT) run before token-shaped ones.
_DETECTORS: tuple[_Detector, ...] = (
    # A private key whose END line is missing (text cut to length, pasted half): hide everything to the end.
    _Detector("pem", re.compile(r"-----BEGIN [A-Z0-9 ]{0,60}PRIVATE KEY-----[\s\S]*", _A), 0),
    _Detector(
        "bearer",
        re.compile(_NOT_ALNUM_BEFORE + r"(authorization[\"']?[ \t]*[:=][ \t]*[\"']?(?:bearer|basic)[ \t]+)([A-Za-z0-9._~+/=-]{8,})", _AI),
        2,
    ),
    _Detector("jwt", re.compile(_NOT_ALNUM_BEFORE + r"eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+", _A), 0),
    _Detector("anthropic_key", re.compile(_NOT_ALNUM_BEFORE + r"sk-ant-[A-Za-z0-9_-]{10,}", _A), 0),
    _Detector("openai_key", re.compile(_NOT_ALNUM_BEFORE + r"sk-[A-Za-z0-9_-]{16,}", _A), 0),
    _Detector(
        "github_token",
        re.compile(_NOT_ALNUM_BEFORE + r"(?:gh[po]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})", _A),
        0,
    ),
    _Detector("slack_token", re.compile(_NOT_ALNUM_BEFORE + r"xox[bap]-[A-Za-z0-9-]{10,}", _A), 0),
    _Detector("aws_access_key", re.compile(r"(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])", _A), 0),
    _Detector(
        "aws_secret",
        re.compile(r"(aws_secret[A-Za-z_]*[\"']?[ \t]*[:=][ \t]*[\"']?)([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])", _AI),
        2,
    ),
    # Any scheme://user:password@ URL (postgres, mysql, redis, mongodb, amqp, https, ...), also with an
    # empty user (redis://:password@host). The password
    # runs up to the LAST '@' before whitespace, so a password containing '@' is fully hidden; both
    # runs are bounded so a long line of URL prefixes stays linear.
    _Detector("db_password", re.compile(r"([a-z][a-z0-9+.-]{1,20}://[^:/@ \t\r\n]{0,256}:)([^ \t\r\n]{1,1024})(@)", _AI), 2),
    _Detector(
        "secret",
        re.compile(r"((?:key|secret|token|password|passwd|api[_-]?key)[\"']?[ \t]*[:=][ \t]*[\"']?)([A-Za-z0-9+/=_.~-]{20,})", _AI),
        2,
    ),
)


_PEM_MAX_BODY = 20000
_PEM_BEGIN = re.compile(r"-----BEGIN ([A-Z0-9 ]{1,60})-----", _A)
_PEM_END = re.compile(r"-----END ([A-Z0-9 ]{1,60})-----", _A)


def _redact_pem_blocks(text: str) -> tuple[str, bool]:
    """Same result as ``-----BEGIN (L)-----[\\s\\S]{0,20000}?-----END \\1-----``, linear in the text."""
    if "-----BEGIN " not in text:
        return text, False
    ends: dict[str, list[int]] = {}
    # Every END start, overlapping ones included ('-----END A-----END B-----' holds two).
    end_pos = 0
    while True:
        found = _PEM_END.search(text, end_pos)
        if found is None:
            break
        ends.setdefault(found.group(1), []).append(found.start())
        end_pos = found.start() + 1
    cursors: dict[str, int] = {}
    parts: list[str] = []
    copied = 0
    pos = 0
    redacted = False
    while True:
        match = _PEM_BEGIN.search(text, pos)
        if match is None:
            break
        label = match.group(1)
        body_start = match.end()
        positions = ends.get(label, [])
        cursor = cursors.get(label, 0)
        while cursor < len(positions) and positions[cursor] < body_start:
            cursor += 1
        cursors[label] = cursor
        if cursor < len(positions) and positions[cursor] - body_start <= _PEM_MAX_BODY:
            parts.append(text[copied : match.start()])
            parts.append("[REDACTED:pem]")
            copied = positions[cursor] + len(f"-----END {label}-----")
            pos = copied
            redacted = True
        else:
            pos = match.start() + 1
    if not redacted:
        return text, False
    parts.append(text[copied:])
    return "".join(parts), True


def redact_secrets(text: str) -> tuple[str, bool]:
    """Replaces secrets with ``[REDACTED:<kind>]``; returns (text, whether anything was replaced)."""
    if not text:
        return text or "", False
    out, redacted = _redact_pem_blocks(text)
    for detector in _DETECTORS:
        marker = f"[REDACTED:{detector.kind}]"

        def _replace(match: re.Match[str], detector: _Detector = detector, marker: str = marker) -> str:
            nonlocal redacted
            redacted = True
            if detector.group == 0:
                return marker
            groups = match.groups()
            return "".join(marker if index + 1 == detector.group else (value or "") for index, value in enumerate(groups))

        out = detector.pattern.sub(_replace, out)
    return out, redacted


def contains_secret(text: str) -> bool:
    return redact_secrets(text)[1]
