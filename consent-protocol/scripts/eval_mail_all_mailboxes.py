#!/usr/bin/env python3
"""Ask the Email specialist 30 made-up questions over three made-up mailboxes.

The planner and the answer are the real model. Gmail is a small stand-in that understands the
search terms the planner writes, so no real mail is read. Ten questions are held out: read their
score, never tune an instruction against them. It scores three things: the right email was found,
the detail is right, and "not found" was said when nothing fits.

    python scripts/eval_mail_all_mailboxes.py --project <GCP project>
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
CASES = ROOT / "scripts/eval_cases/mail_all_mailboxes.v1.json"
_TOKEN = re.compile(r'-?[A-Za-z_]+:(?=[({])|-?(?:[A-Za-z_]+:)?"[^"]*"|[(){}]|[^\s(){}]+')
_UNITS = {"d": 1, "m": 30, "y": 365}


def _words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", text.casefold())


def matches(query: str, mail: dict[str, Any], now: datetime) -> bool:
    """Gmail's search over one email: words, phrases, OR, groups, senders and dates."""
    tokens = _TOKEN.findall(re.sub(r":\s+", ":", query))
    fields = {"from": mail["sender"], "subject": mail["subject"]}
    everything = " ".join([mail["sender"], mail["subject"], mail["body"]])

    def holds(value: str, field: str) -> bool:
        want, have = _words(value), _words(fields.get(field, everything))
        return any(have[i : i + len(want)] == want for i in range(len(have) - len(want) + 1))

    def when(value: str) -> datetime:
        if value.isdigit() and len(value) > 8:
            return datetime.fromtimestamp(int(value), tz=now.tzinfo)
        return datetime(*map(int, re.split(r"[/-]", value)), tzinfo=now.tzinfo)

    def term(part: str, field: str) -> bool:
        operator, colon, value = part.partition(":")
        if not colon or operator.startswith('"'):
            return holds(part, field)
        operator = operator.casefold()
        if operator in {"after", "newer", "before", "older"}:
            later = mail["at"] >= when(value)
            return later if operator in {"after", "newer"} else not later
        if operator in {"newer_than", "older_than"}:
            edge = now - timedelta(days=int(value[:-1]) * _UNITS[value[-1].casefold()])
            return (mail["at"] >= edge) == (operator == "newer_than")
        if operator in {"from", "subject"}:
            return holds(value, operator)
        # Everything here is received, read, ordinary mail without attachments.
        return (operator, value.casefold()) in {
            ("in", "inbox"),
            ("in", "anywhere"),
            ("is", "read"),
            ("category", "primary"),
        }

    def group(field: str, close: str) -> bool:
        any_of = close == "}"
        results: list[bool] = []
        joined = False
        while tokens and (part := tokens.pop(0)) != close:
            if part == "OR":
                joined = True
                continue
            if part == "AND":
                continue
            negative = len(part) > 1 and part[0] == "-"
            part = part[1:] if negative else part
            if part in {"(", "{"}:
                found = group(field, "})"[part == "("])
            elif part.endswith(":") and tokens and tokens[0] in {"(", "{"}:
                found = group(part[:-1].casefold(), "})"[tokens.pop(0) == "("])
            else:
                found = term(part, field)
            found = found != negative
            if joined and results:
                results[-1] = results[-1] or found
            else:
                results.append(found)
            joined = False
        return any(results) if any_of else all(results)

    return group("", "")


class FakeReader:
    """The rows ``GmailMetadataReader`` would return for one mailbox."""

    def __init__(self, box: str, mail: list[dict[str, Any]], now: datetime, log: list) -> None:
        self.account = f"sub-{box}"
        self._box, self._now, self._log = box, now, log
        self._mail = sorted(mail, key=lambda each: each["at"], reverse=True)
        self._ids: tuple[str, ...] = ()

    async def read(self, operation: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self._log.append((self._box, operation, dict(arguments)))
        if operation == "read_message_by_id":
            found = [each for each in self._mail if each["id"] in arguments["message_ids"]]
        else:
            query = str(arguments.get("query") or "")
            found = [each for each in self._mail if matches(query, each, self._now)]
        limit = arguments.get("limit") or 10
        bodies = operation in {"read_message", "read_thread", "read_message_by_id", "analyze_mail"}
        shown = found[:limit]
        self._ids = tuple(each["id"] for each in shown)
        rows = [
            {
                "source_ref": f"mail:{ordinal}",
                "subject": each["subject"],
                "sender": each["sender"],
                "received_at": each["at"].isoformat(),
                "thread_ref": f"thread:{ordinal}",
                **({"body": each["body"], "body_truncated": False} if bodies else {}),
            }
            for ordinal, each in enumerate(shown, 1)
        ]
        beyond = operation == "search_inbox" and len(found) > limit
        return {
            "status": "ok",
            "operation": operation,
            "mailbox": arguments.get("mailbox", "inbox"),
            "untrusted_external_content": rows,
            "truncated": beyond,
            "metadata_only": not bodies,
            "one_page_only": True,
            "coverage": {
                "operation": operation,
                "unit": "messages",
                "assessed": len(rows),
                "returned": len(rows),
                "matches_beyond_page": beyond,
                "items_omitted": False,
                "content_shortened": False,
            },
        }

    async def require_current(self) -> None:
        return None

    def offered_message_ids(self) -> tuple[str, ...]:
        return self._ids

    def calendar_source_credential_id(self) -> str:
        return "main-credential"


class FakePort:
    """The pod's Email port, over made-up mail. ``lost`` mailboxes need reconnecting."""

    def __init__(self, cases: dict[str, Any], lost: tuple[str, ...] = ()) -> None:
        self.now = datetime.fromisoformat(cases["now"])
        self.log: list[tuple[str, str, dict[str, Any]]] = []
        self._addresses, self._lost = cases["mailboxes"], lost
        self.mail = [
            dict(
                zip(("id", "box", "at", "sender", "subject", "body"), row, strict=True),
                at=datetime.fromisoformat(row[2]),
            )
            for row in cases["mail"]
        ]

    async def mailboxes(self) -> list[Any]:
        from hushh_mcp.services.pod_all_mail_reader import Mailbox

        return [
            Mailbox(key, email, None, "reconnect_required")
            if key in self._lost
            else Mailbox(key, email, key)
            for key, email in self._addresses.items()
        ]

    def bound_reader(self, box: str, _user: str, _access: Any, _expect: str = "") -> FakeReader:
        return FakeReader(box, [m for m in self.mail if m["box"] == box], self.now, self.log)

    def reader(self, *, expect_account: str = "", mailbox: str = "", **kwargs: Any) -> Any:
        from hushh_mcp.services.pod_all_mail_reader import AllMailReader

        if expect_account:
            return self.bound_reader("default", "", None)
        return AllMailReader(
            port=self,
            user_id=kwargs["user_id"],
            require_access=kwargs["require_access"],
            only=mailbox,
        )


async def _allowed() -> None:
    return None


async def ask(port: Any, question: str, gene: Any, reader_factory: Any) -> dict[str, Any]:
    from hushh_mcp.services.email_delegated_read import run_delegated_mail_read

    return await run_delegated_mail_read(
        gmail=port,
        user_id="eval-owner",
        consent_token="eval-token",  # noqa: S106 - made-up authority
        conversation_id="eval",
        message=question,
        require_access=_allowed,
        receipt_reads=True,
        require_explicit_latest=True,
        gene_runner=gene,
        reader_factory=reader_factory,
        clock=lambda: datetime.fromisoformat("2026-12-23T17:00:00+00:00"),
    )


def score(case: dict[str, Any], result: dict[str, Any]) -> str:
    """Empty when right, else what was wrong."""
    status, text = result["structured"]["status"], result["response"]
    if case.get("receipts"):
        return "" if status == "receipt_functions_required" else f"read mail instead ({status})"
    offered = (result.get("offer") or {}).get("message_ids") or []
    refs = [int(item["source_ref"].split(":")[1]) for item in result["structured"]["sources"]]
    cited = {offered[ref - 1] for ref in refs if ref <= len(offered)}
    if case.get("none"):
        admitted = re.search(
            r"(?i)\b(did ?n.t|did not|do ?n.t|do not|does ?n.t|does not|no|not|couldn.t|could not)\b",
            text,
        )
        return "" if admitted and not re.search(case.get("not_say", r"(?!)"), text) else "made up"
    if not set(case["find"]) <= cited:
        return f"wrong email: wanted {case['find']}, cited {sorted(cited)}"
    if cited & set(case.get("not", ())):
        return "used another mailbox"
    return "" if re.search(case.get("say", ""), text) else "detail missing"


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--main-only", action="store_true", help="read one mailbox, as before")
    parser.add_argument("--json", type=Path)
    options = parser.parse_args()
    os.environ["GENAI_GOOGLE_CLOUD_PROJECT"] = options.project
    os.environ.setdefault("GOOGLE_CLOUD_PROJECT", options.project)
    os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "True")
    os.environ.setdefault("HUSHH_VERTEX_LOCATIONS", "global")

    from hushh_mcp.agents.email.runtime import run_email_gene

    cases = json.loads(CASES.read_text())
    calls = 0
    turns = asyncio.Semaphore(6)

    async def gene(**kwargs: Any) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        return await run_email_gene(**kwargs)

    async def run(case: dict[str, Any]) -> dict[str, Any]:
        async with turns:
            port: Any = FakePort(cases)
            log = port.log
            factory = port.reader
            if options.main_only:
                whole = port
                port = object()
                factory = lambda **_: whole.bound_reader("default", "", None)  # noqa: E731
            result = await ask(port, case["ask"], gene, factory)
        plans = [f"{op} {args.get('query', '')}" for box, op, args in log if box == "default"]
        return {
            **case,
            "wrong": score(case, result),
            "plans": plans or [f"{box}: {op} {args.get('query', '')}" for box, op, args in log],
            "answer": result["response"],
        }

    done = await asyncio.gather(*(run(case) for case in cases["questions"]))
    for held in (False, True):
        part = [each for each in done if bool(each.get("held_out")) == held]
        right = sum(not each["wrong"] for each in part)
        print(f"{'held out' if held else 'tuned on'}: {right} of {len(part)} right")
    print(f"model calls: {calls} for {len(done)} questions")
    for each in done:
        if each["wrong"]:
            print(
                f"\n{each['ask']!r}: {each['wrong']}\n  {each['plans']}\n  {each['answer'][:400]}"
            )
    if options.json:
        options.json.write_text(json.dumps(done, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
