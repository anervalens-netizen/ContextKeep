"""Conservative HTTP 429 handling for stateless MCP stdio adapters.

Raise RateLimited(response.getheader("Retry-After")) on an actual HTTP 429.
Wrap the one-attempt transport in dispatch. Never infer throttling from a
tool payload, transport exception or provider error.
"""
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from math import ceil
import re
import time

# Explicit local reads only. An unknown method, a new tool, or a call that
# could submit an inference request must never inherit replay eligibility.
_LOCAL = frozenset({
    "list_tasks", "list_projects", "list_records", "list_blockers",
    "get_task", "get_capabilities", "get_record", "get_project",
    "get_project_dossier", "get_portfolio", "resume_task",
    "list_sources", "get_source", "search_source_evidence",
})


def retry_delay(value):
    if not isinstance(value, str) or len(value) > 80:
        return None
    value = value.strip()
    if re.fullmatch(r"[0-9]{1,9}", value):
        return int(value)
    # Only the standard HTTP date form. Do not retry malformed hints.
    if not re.fullmatch(r"[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT", value):
        return None
    try:
        until = parsedate_to_datetime(value)
        return max(0, ceil((until - datetime.now(timezone.utc)).total_seconds()))
    except (TypeError, ValueError, OverflowError):
        return None


class RateLimited(Exception):
    def __init__(self, header):
        super().__init__("HTTP 429")
        self.delay = retry_delay(header)


def _local_read(msg):
    if msg.get("method") == "tools/list":
        return True
    params = msg.get("params")
    if msg.get("method") != "tools/call" or not isinstance(params, dict):
        return False
    name = params.get("name")
    args = params.get("arguments", {})
    return isinstance(name, str) and isinstance(args, dict) and (
        name in _LOCAL or (name == "search_context" and args.get("localOnly") is True)
    )


def dispatch(msg, send_once, sleep=time.sleep):
    for attempt in range(2):
        try:
            return send_once(msg)
        except RateLimited as ex:
            if "id" not in msg:
                return None
            read = _local_read(msg)
            if read and not attempt and ex.delay is not None and ex.delay <= 2:
                sleep(max(0.1, ex.delay))
                continue
            hint = f" Wait {ex.delay} s." if ex.delay is not None else " Wait before retrying."
            if not read:
                hint += " No automatic replay. Check the original receipt before any write retry."
            return {
                "jsonrpc": "2.0", "id": msg["id"],
                "error": {
                    "code": -32029,
                    "message": "ContextKeep HTTP 429 (rate limit)." + hint,
                    "data": {"httpStatus": 429, "retryAfterSeconds": ex.delay,
                             "automaticRetries": attempt, "safeLocalRead": read},
                },
            }
