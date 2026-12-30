# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""KGP Superintelligence Memory Core PR #7 hardening & parity proofs for hushh-research.

Covers all five locked hardening invariants (DECISIONS.md 30 Dec K1-K3):
1. KGP Q7: Raw-file & wiki internal recall secret redaction + secret-oracle resistance
   across TXT/JSON/CSV/PDF/XLSX, search_files, owner_search, read_file, and wiki recall.
2. KGP Q10: True random-salt per-page DEKs in a write-ahead sealed monotonic Wiki keyring
   (irreversible key shredding, epoch rollback refusal, erase-wins reconciliation).
3. KGP Q10 (K2): Eager one-time crash-safe wake re-encryption of legacy v1 Wiki pages
   across all 4 mid-migration crash points + automatic pod-wake hook.
4. KGP Q8: Durable master-scoped encrypted erase-wins file tombstones blocking
   backup/snapshot replay resurrection while preserving live survivors.
5. KGP Q2 & Q3: Atomic private reclassification failing closed on active Data Door grants
   (PKM_GRANT_PINNED), preserving sibling ordinary facts, downgrading PKM receipts to
   local_only, and keeping owner-private facts recallable only after owner verification.
6. KGP Q4: Pinned-page & pinned-folder priority ahead of recency in the 8,000-char
   hot digest (preventing critical standing facts from evicting under overflow).
"""

from __future__ import annotations

import base64
import io
import json
import shutil
import time
from contextlib import asynccontextmanager
from pathlib import Path

import openpyxl
import pytest

from hushh_mcp.one_adk import files_tools
from hushh_mcp.one_adk.wiki_recall_tools import (
    execute_pod_wiki_tool,
    wrap_wiki_hot_digest_text,
)
from hushh_mcp.services import byoc_key_custody
from hushh_mcp.services.pod_files import runtime as pod_runtime
from hushh_mcp.services.pod_files.library import FilesLibrary, FilesRefused
from hushh_mcp.services.pod_files.storage import FilesLocalStore
from hushh_mcp.services.pod_object_version import ABSENT
from hushh_mcp.services.wiki_memory import (
    WIKI_HOT_MAX_CHARS,
    WIKI_KEYRING_EAGER_MIGRATE_ENV,
    WIKI_KEYRING_WRITE_V2_ENV,
    WikiClaim,
    WikiKnowledgeWriter,
    WikiLibrary,
    WikiOwnerMigrator,
    WikiPageRevision,
    WikiProjectionEngine,
    WikiRefused,
    WikiSourceRef,
    open_revision_with_page_key,
    wiki_keyring_eager_migrate_enabled,
    wiki_keyring_write_v2_enabled,
)


async def _allow(*_args, **_kwargs) -> None:
    return None


def _make_pdf_bytes(text: str) -> bytes:
    stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("latin-1")
    objs = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        (
            b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n"
        ),
        f"4 0 obj << /Length {len(stream)} >>\nstream\n".encode("ascii")
        + stream
        + b"\nendstream endobj\n",
        b"5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = []
    for obj in objs:
        offsets.append(len(out))
        out.extend(obj)
    xref = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer << /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(out)


def _make_xlsx_bytes(rows: list[list[object]]) -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Accounts"
    for row in rows:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()


async def _upload_file(
    lib: FilesLibrary,
    name: str,
    data: bytes,
    *,
    parent: str = "root",
    request_id: str,
) -> dict:
    entry = await lib.create(name=name, parent=parent, size=len(data), request_id=request_id)
    if data:
        await lib.put_chunk(entry["id"], 0, data)
    return dict(await lib.complete(entry["id"]))


async def _seed_legacy_v1_wiki_page(
    wiki: WikiLibrary,
    *,
    page_id: str,
    title: str,
    folder: str,
    revisions: list[tuple[str, str]],
    state: str = "active",
    extra_head_fields: dict[str, object] | None = None,
) -> tuple[bytes, list[str]]:
    """Seed a genuine legacy v1 deterministic-key Wiki page (key_version=1, content_key_b64)."""
    legacy_key = wiki._derive_legacy_v1_page_content_key(page_id, 0)
    rev_ids: dict[str, str] = {}
    rev_blob_paths: list[str] = []
    now_ms = int(time.time() * 1000)
    last_doc: WikiPageRevision | None = None
    for idx, (tldr, body) in enumerate(revisions, start=1):
        claim_id = f"wcl_{page_id[-12:]}{idx:04x}"
        next_claim_id = f"wcl_{page_id[-12:]}{idx + 1:04x}" if idx < len(revisions) else None
        doc = WikiPageRevision.build(
            page_id=page_id,
            revision=idx,
            title=title,
            folder=folder,
            tldr=tldr,
            status_as_of="2026-12-01",
            body=body,
            claims=[
                WikiClaim(
                    claim_id=claim_id,
                    statement=f"{tldr} (rev {idx})",
                    status="active" if idx == len(revisions) else "superseded",
                    observed_at=f"2026-12-0{idx}",
                    confidence=0.95,
                    source_ids=("wsr_0000000000000001",),
                    superseded_by=next_claim_id,
                ).to_dict()
            ],
            links=[],
            source_ids=["wsr_0000000000000001"],
            updated_at=now_ms + idx,
        )
        rid = wiki._make_revision_id(page_id, idx, f"legacy-v1-seed-{idx}")
        blob_path = await wiki._write_immutable_revision(doc, revision_id=rid, page_key=legacy_key)
        rev_ids[str(idx)] = rid
        rev_blob_paths.append(blob_path)
        last_doc = doc

    assert last_doc is not None
    head_doc: dict[str, object] = {
        "page_id": page_id,
        "revision": len(revisions),
        "title": last_doc.title,
        "folder": last_doc.folder,
        "tldr": last_doc.tldr,
        "status_as_of": last_doc.status_as_of,
        "updated_at": last_doc.updated_at,
        "state": state,
        "key_version": 1,
        "key_epoch": 0,
        "content_key_b64": base64.b64encode(legacy_key).decode("ascii"),
        "revision_ids": rev_ids,
        "idempotency": {},
    }
    if extra_head_fields:
        head_doc.update(extra_head_fields)
    await wiki._write_json(wiki._head_path(page_id), head_doc, ABSENT)
    return legacy_key, rev_blob_paths


# ---------------------------------------------------------------------------
# 1. KGP Q7 — Strict Raw-File & Wiki Recall Secret Redaction + Oracle Resistance
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_kgp_q7_raw_file_and_wiki_recall_redaction_and_secret_oracle_resistance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lib = FilesLibrary(
        owner="owner-q7",
        key=b"Q" * 32,
        store=FilesLocalStore(str(tmp_path / "files")),
        check=_allow,
    )

    @asynccontextmanager
    async def fake_operation(**_kwargs):
        yield lib

    monkeypatch.setattr(files_tools, "operation", fake_operation)
    monkeypatch.setattr(files_tools, "require_files_access", _allow)

    card_num = "4532-0151-1283-0366"
    aadhaar_num = "2341 2341 2346"
    iban_num = "GB82WEST12345698765432"
    openai_key = "sk-" + "proj-" + "TestSecretKey" + "998877665544332211"
    hfg_token = "HFG:eyJ0ZXN0IjoxfQ." + ("a" * 64)
    secret_ref = "one_secret_" + "ref:" + "0123456789" + "abcdef9876"
    pem_body_fragment = "MIIEvQIBADANBgkqhkiG9w0BAQEF"
    pem_block = f"-----BEGIN PRIVATE KEY-----\n{pem_body_fragment}\n-----END PRIVATE KEY-----"
    json_pwd = "MyStr0ng!Pass9"
    json_api = "AbCd" + "EfGh" + "1234" + "5678"
    csv_pwd = "CsvTr@velPass88"
    xlsx_pwd = "XlsxV@ultPass99"

    txt_payload = "\n".join(
        [
            "Quarterly travel itinerary to Lisbon with conference badge.",
            f"Corporate card {card_num} is for Lisbon flights.",
            f"Government Aadhaar {aadhaar_num} stored locally.",
            f"Wire settlement IBAN {iban_num} for vendor.",
            f"OpenAI integration key={openai_key}",
            f"Grant handle {hfg_token} and ref {secret_ref}",
            pem_block,
        ]
    ).encode("utf-8")
    json_payload = json.dumps(
        {
            "trip": "Lisbon Summit",
            "password": json_pwd,
            "api_key": json_api,
            "hotel": "Bairro Alto",
        }
    ).encode("utf-8")
    csv_payload = (
        f"service,password,notes\nairline_portal,{csv_pwd},Lisbon departure gate B4\n"
    ).encode("utf-8")
    pdf_payload = _make_pdf_bytes(f"Lisbon Invoice IBAN {iban_num} key {openai_key}")
    xlsx_payload = _make_xlsx_bytes(
        [
            ["Service", "Password", "API_Key", "City"],
            ["CloudPortal", xlsx_pwd, openai_key, "Lisbon"],
        ]
    )

    txt_entry = await _upload_file(lib, "travel-notes.txt", txt_payload, request_id="q7-txt-0001")
    json_entry = await _upload_file(lib, "config.json", json_payload, request_id="q7-json-0001")
    csv_entry = await _upload_file(lib, "accounts.csv", csv_payload, request_id="q7-csv-0001")
    pdf_entry = await _upload_file(lib, "invoice.pdf", pdf_payload, request_id="q7-pdf-0001")
    xlsx_entry = await _upload_file(lib, "vault.xlsx", xlsx_payload, request_id="q7-xlsx-0001")

    # 1. read_file across ALL 5 formats must redact every secret and keep ordinary content.
    all_raw_secrets = [
        card_num,
        aadhaar_num,
        iban_num,
        openai_key,
        hfg_token,
        secret_ref,
        pem_body_fragment,
        json_pwd,
        json_api,
        csv_pwd,
        xlsx_pwd,
    ]
    for entry in (txt_entry, json_entry, csv_entry, pdf_entry, xlsx_entry):
        res = await files_tools.read_file(entry["id"])
        assert res["status"] == "ok"
        assert res["extracted"] is True
        assert res["redacted_secret_spans"] >= 1
        content = res["untrusted_content"]
        assert "[REDACTED_SECRET]" in content
        assert "Lisbon" in content
        for raw_secret in all_raw_secrets:
            assert raw_secret not in content, f"{raw_secret} leaked in {entry['name']}"

    # 2. Secret-oracle resistance: searching raw secrets OR redaction marker returns ZERO hits!
    oracle_queries = [
        card_num,
        "4532-0151",
        aadhaar_num,
        iban_num,
        openai_key,
        hfg_token,
        secret_ref,
        pem_body_fragment,
        json_pwd,
        json_api,
        csv_pwd,
        "[REDACTED_SECRET]",
        "REDACTED_SECRET",
    ]
    for probe in oracle_queries:
        adk_search = await files_tools.search_files(probe, include_drive=False)
        assert adk_search["status"] == "ok"
        assert adk_search["matches"] == [], f"search_files oracle leaked for {probe!r}"
        owner_hits = await files_tools.owner_search(lib, probe)
        assert owner_hits == [], f"owner_search oracle leaked for {probe!r}"

    # 3. Positive control: non-secret query on the same files succeeds with redacted matched lines!
    adk_ok = await files_tools.search_files("Lisbon", include_drive=False)
    assert adk_ok["status"] == "ok"
    matched_names = {m["name"] for m in adk_ok["matches"]}
    assert {"travel-notes.txt", "config.json", "accounts.csv"} <= matched_names
    for m in adk_ok["matches"]:
        line = str(m.get("matched_line") or "")
        for raw_secret in all_raw_secrets:
            assert raw_secret not in line

    owner_ok = await files_tools.owner_search(lib, "Bairro Alto")
    assert len(owner_ok) == 1
    assert owner_ok[0]["name"] == "config.json"
    assert json_pwd not in owner_ok[0]["matchedLine"]
    assert json_api not in owner_ok[0]["matchedLine"]
    assert "[REDACTED_SECRET]" in owner_ok[0]["matchedLine"]

    # 4. Wiki recall & lexical search secret-oracle resistance + hot-digest screening.
    wiki = WikiLibrary(
        owner="owner-q7",
        key=b"W" * 32,
        store=FilesLocalStore(str(tmp_path / "wiki")),
        check=_allow,
    )
    created = await wiki.create_page(
        title="Travel Ops",
        folder="notes",
        tldr=f"Lisbon card {card_num}",
        body=f"## Notes\n\nLisbon booking with key {openai_key} and IBAN {iban_num}.",
        claims=[
            WikiClaim(
                claim_id="wcl_0000000000000071",
                statement=f"Lisbon invoice uses {iban_num} and token {hfg_token}",
                status="active",
                observed_at="2026-12-30",
                confidence=0.9,
                source_ids=(),
            ).to_dict()
        ],
        idempotency_key="q7-wiki-seed-1",
    )
    # Secret-oracle probe against Wiki lexical index returns zero hits.
    for probe in (card_num, openai_key, iban_num, hfg_token):
        assert await wiki.search(probe) == []
        tool_absent = await execute_pod_wiki_tool(wiki, "search_wiki", {"query": probe})
        assert tool_absent["status"] == "absent"
        assert tool_absent["results"] == []

    # Ordinary query returns redacted snippets, claims_preview, page body, and hot digest.
    tool_search = await execute_pod_wiki_tool(wiki, "search_wiki", {"query": "Lisbon"})
    assert tool_search["status"] == "ok"
    serialized_search = json.dumps(tool_search)
    for raw_secret in (card_num, openai_key, iban_num, hfg_token):
        assert raw_secret not in serialized_search

    tool_read = await execute_pod_wiki_tool(wiki, "read_wiki_page", {"page_id": created["page_id"]})
    assert tool_read["status"] == "ok"
    serialized_read = json.dumps(tool_read)
    for raw_secret in (card_num, openai_key, iban_num, hfg_token):
        assert raw_secret not in serialized_read

    wrapped_hot = wrap_wiki_hot_digest_text(f"- Lisbon card {card_num} and key {openai_key}")
    assert card_num not in wrapped_hot
    assert openai_key not in wrapped_hot


# ---------------------------------------------------------------------------
# 2. KGP Q10 — Sealed Monotonic Random-Salt Wiki Keyring & Irreversible Shred
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_kgp_q10_random_salt_keyring_irreversible_shred_and_rollback_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(WIKI_KEYRING_WRITE_V2_ENV, "1")
    master_key = b"\x42" * 32
    store_a = FilesLocalStore(str(tmp_path / "wiki_a"))
    store_b = FilesLocalStore(str(tmp_path / "wiki_b"))
    wiki_a = WikiLibrary(owner="owner-q10", key=master_key, store=store_a, check=_allow)
    wiki_b = WikiLibrary(owner="owner-q10", key=master_key, store=store_b, check=_allow)

    # Identical owner + master_key + page_id MUST mint distinct random-salt DEKs.
    page_a_id = "wpg_a100000000000001"
    page_b_id = "wpg_b200000000000002"
    page_a1 = await wiki_a.create_page(
        page_id=page_a_id,
        title="Alpha Live",
        folder="notes",
        tldr="Stays alive",
        body="Alpha confidential live body.",
        idempotency_key="q10-a1",
    )
    await wiki_b.create_page(
        page_id=page_a_id,
        title="Alpha Live",
        folder="notes",
        tldr="Stays alive",
        body="Alpha confidential live body.",
        idempotency_key="q10-b1",
    )
    dek_a = wiki_a._keyring_deks[(page_a_id, 0)]
    dek_b = wiki_b._keyring_deks[(page_a_id, 0)]
    assert dek_a != dek_b
    assert dek_a != wiki_a._derive_legacy_v1_page_content_key(page_a_id, 0)

    # New v2 heads store NO content_key_b64 and every .bin keeps the 64-hex stem invariant.
    head_a1, _ = await wiki_a._read_json(wiki_a._head_path(page_a1["page_id"]))
    assert head_a1 is not None
    assert head_a1["key_version"] == 2
    assert head_a1["key_epoch"] == 0
    assert "content_key_b64" not in head_a1
    for blob_path in (tmp_path / "wiki_a").rglob("*.bin"):
        assert len(blob_path.stem) == 64

    # Create Page B, capture its ciphertext + pre-forget keyring snapshot & raw keyring blob.
    page_b = await wiki_a.create_page(
        page_id=page_b_id,
        title="Beta Erase Me",
        folder="notes",
        tldr="Sensitive beta note",
        body="TOP-SECRET-BETA-PHRASE-9911",
        idempotency_key="q10-b2",
    )
    head_b_path = wiki_a._head_path(page_b["page_id"])
    head_b_disk_before_forget = await store_a.get(head_b_path)
    assert head_b_disk_before_forget is not None
    head_b_before, _ = await wiki_a._read_json(head_b_path)
    assert head_b_before is not None
    rev_b_id = head_b_before["revision_ids"]["1"]
    rev_b_path = wiki_a._revision_path(rev_b_id)
    retained_rev_b_bytes, _ = await store_a.get_with_generation(rev_b_path)
    assert retained_rev_b_bytes is not None
    assert b"TOP-SECRET-BETA-PHRASE-9911" not in retained_rev_b_bytes

    snapshot_before_forget = wiki_a.export_keyring_snapshot()
    keyring_path = wiki_a._keyring_path()
    keyring_disk_before_forget = await store_a.get(keyring_path)
    assert keyring_disk_before_forget is not None

    # Rotate Page A key and prove old epoch DEK is irreversibly shredded.
    head_a_r1, _ = await wiki_a._read_json(wiki_a._head_path(page_a1["page_id"]))
    assert head_a_r1 is not None
    old_a_rev_path = wiki_a._revision_path(head_a_r1["revision_ids"]["1"])
    old_a_cipher = await store_a.get(old_a_rev_path)
    assert old_a_cipher is not None
    rot = await wiki_a.rotate_page_content_key_and_prune_history(
        page_a1["page_id"], idempotency_key="q10-rot-a1"
    )
    assert rot["key_destroyed"] is True
    assert rot["new_key_epoch"] == 1
    assert (page_a_id, 0) not in wiki_a._keyring_deks
    new_dek_a = wiki_a._keyring_deks[(page_a_id, 1)]
    assert new_dek_a != dek_a
    # Old ciphertext cannot be opened with new DEK, master key, or deterministic derivation.
    for wrong_key in (
        new_dek_a,
        master_key,
        wiki_a._derive_legacy_v1_page_content_key(page_a1["page_id"], 0),
    ):
        with pytest.raises(WikiRefused, match="WIKI_INTEGRITY_FAILURE"):
            open_revision_with_page_key(
                old_a_cipher,
                page_content_key=wrong_key,
                owner=wiki_a.owner,
                account_generation=wiki_a.account_generation,
                library_id=wiki_a.library_id,
                path=old_a_rev_path,
            )

    # Irreversibly forget Page B.
    forgotten = await wiki_a.forget_page(page_b["page_id"], idempotency_key="q10-forget-b")
    assert forgotten["key_destroyed"] is True
    assert (page_b_id, 0) not in wiki_a._keyring_deks

    with pytest.raises(WikiRefused, match="WIKI_KEY_ERASED"):
        await wiki_a.read_page(page_b["page_id"])

    # Recall tool must return privacy-fenced stale envelope even after key shredding.
    recalled_b = await execute_pod_wiki_tool(
        wiki_a, "read_wiki_page", {"page_id": page_b["page_id"]}
    )
    assert recalled_b["status"] == "stale"
    assert recalled_b["body"] == "[page removed by owner request]"
    assert "TOP-SECRET-BETA-PHRASE-9911" not in json.dumps(recalled_b)

    # Monotonic epoch rollback via save_keyring_snapshot MUST be refused!
    with pytest.raises(WikiRefused, match="WIKI_KEYRING_ROLLBACK_REFUSED"):
        await wiki_a.save_keyring_snapshot(snapshot_before_forget)

    # Erase-wins reconcile_keyring_snapshot MUST keep Page B erased while advancing epoch!
    reconciled = await wiki_a.reconcile_keyring_snapshot(snapshot_before_forget)
    assert reconciled["blocked_erased_keys"] >= 1
    with pytest.raises(WikiRefused, match="WIKI_KEY_ERASED"):
        await wiki_a.read_page(page_b["page_id"])

    # Out-of-band storage rollback attack: restore older keyring.bin, head_b, AND rev_b on disk
    # and cold-reopen. Durable page tombstone MUST STILL enforce erase-wins!
    (tmp_path / "wiki_a" / keyring_path).write_bytes(keyring_disk_before_forget)
    (tmp_path / "wiki_a" / head_b_path).write_bytes(head_b_disk_before_forget)
    (tmp_path / "wiki_a" / rev_b_path).write_bytes(retained_rev_b_bytes)
    cold = WikiLibrary(owner="owner-q10", key=master_key, store=store_a, check=_allow)
    with pytest.raises(WikiRefused, match="WIKI_KEY_ERASED"):
        await cold.read_page(page_b["page_id"])

    # Write-ahead CAS rollback safety: failed keyring write leaves zero dangling DEKs in memory.
    live_wiki = WikiLibrary(
        owner="owner-q10-cas",
        key=master_key,
        store=FilesLocalStore(str(tmp_path / "wiki_cas")),
        check=_allow,
    )
    orig_put = live_wiki.store.put_if_generation

    async def fail_keyring_put(path: str, data: bytes, expected):
        if "custody/" in path:
            return None  # simulate CAS conflict
        return await orig_put(path, data, expected)

    monkeypatch.setattr(live_wiki.store, "put_if_generation", fail_keyring_put)
    cas_page_id = "wpg_c300000000000003"
    with pytest.raises(WikiRefused, match="WIKI_KEYRING_CAS_CONFLICT"):
        await live_wiki._ensure_page_dek_in_keyring(cas_page_id, 0)
    assert (cas_page_id, 0) not in live_wiki._keyring_deks
    assert live_wiki._keyring_epoch == 0


# ---------------------------------------------------------------------------
# 3. KGP Q10 (K2) — Eager Crash-Safe Legacy v1 Wake Migration + Pod Wake Hook
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "crash_step",
    ["keyring_mint", "reseal_revision", "head_commit", "keyring_shred"],
)
async def test_kgp_q10_legacy_v1_migration_crash_mid_flight_is_zero_loss_and_idempotent(
    tmp_path: Path, crash_step: str
) -> None:
    master_key = b"\x77" * 32
    store = FilesLocalStore(str(tmp_path / f"mig_{crash_step}"))
    wiki = WikiLibrary(owner="owner-mig", key=master_key, store=store, check=_allow)

    page_id = "wpg_1000000000000001"
    legacy_key, old_blob_paths = await _seed_legacy_v1_wiki_page(
        wiki,
        page_id=page_id,
        title="Legacy Travel Notes",
        folder="travel",
        revisions=[
            ("Initial draft", "Draft itinerary v1 for Kyoto."),
            ("Confirmed plan", "Confirmed Shinkansen seats for Kyoto v2."),
        ],
    )

    # Readable before migration.
    before = await wiki.read_page(page_id)
    assert "Confirmed Shinkansen seats" in before["body"]

    # Inject crash at exact step.
    with pytest.raises(RuntimeError, match=f"simulated_migration_crash_after_{crash_step}"):
        await wiki.migrate_legacy_v1_pages_to_keyring(_fail_after_step=crash_step)

    # Cold-reopen IMMEDIATELY after crash: ZERO data loss across both r1 and r2!
    reopened_mid = WikiLibrary(owner="owner-mig", key=master_key, store=store, check=_allow)
    mid_r1 = await reopened_mid.read_page(page_id, revision=1)
    mid_r2 = await reopened_mid.read_page(page_id, revision=2)
    assert "Draft itinerary v1 for Kyoto." in mid_r1["body"]
    assert "Confirmed Shinkansen seats for Kyoto v2." in mid_r2["body"]

    # Resume migration cleanly to completion.
    res = await reopened_mid.migrate_legacy_v1_pages_to_keyring()
    assert res["status"] == "completed"
    assert res["purged_legacy_blobs"] == 2

    # Verify upgraded v2 head, purged legacy blobs, and cryptographic independence from v1 key.
    head_after, _ = await reopened_mid._read_json(reopened_mid._head_path(page_id))
    assert head_after is not None
    assert head_after["key_version"] == 2
    assert head_after["key_epoch"] == 1
    assert "content_key_b64" not in head_after
    assert "pending_legacy_purge_ids" not in head_after
    for old_path in old_blob_paths:
        assert await store.get(old_path) is None

    # New revision blob CANNOT be opened with the old deterministic legacy v1 key!
    new_rev2_path = reopened_mid._revision_path(head_after["revision_ids"]["2"])
    new_rev2_cipher = await store.get(new_rev2_path)
    assert new_rev2_cipher is not None
    with pytest.raises(WikiRefused, match="WIKI_INTEGRITY_FAILURE"):
        open_revision_with_page_key(
            new_rev2_cipher,
            page_content_key=legacy_key,
            owner=reopened_mid.owner,
            account_generation=reopened_mid.account_generation,
            library_id=reopened_mid.library_id,
            path=new_rev2_path,
        )

    # Cold-reopen again: both revisions remain readable & second wake is an instant noop.
    cold = WikiLibrary(owner="owner-mig", key=master_key, store=store, check=_allow)
    assert "Draft itinerary v1 for Kyoto." in (await cold.read_page(page_id, revision=1))["body"]
    assert "Confirmed Shinkansen seats" in (await cold.read_page(page_id, revision=2))["body"]
    second = await cold.migrate_legacy_v1_pages_to_keyring()
    assert second["status"] == "already_completed"
    assert second["migrated_count"] == 0


@pytest.mark.asyncio
async def test_kgp_q10_pod_runtime_eager_wake_migration_rewraps_legacy_v1_automatically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = FilesLocalStore(str(tmp_path / "pod_wake"))

    async def _verify_bucket(_ref: str) -> None:
        return None

    store.verify_bucket = _verify_bucket  # type: ignore[attr-defined]
    raw_key = b"\x61" * 32

    # Pre-seed a legacy v1 page directly in the pod store before pod wake.
    seeder = WikiLibrary(
        owner="owner_wake_pod",
        key=raw_key,
        store=store,
        check=_allow,
        account_generation=1,
        library_id="wake-lib-01",
    )
    page_id = "wpg_2000000000000002"
    _legacy_key, old_blob_paths = await _seed_legacy_v1_wiki_page(
        seeder,
        page_id=page_id,
        title="Standing Preferences",
        folder="prefs",
        revisions=[("Coffee note", "Drinks single-origin Ethiopian pour-over.")],
    )

    files_lib = FilesLibrary(owner="owner_wake_pod", key=raw_key, store=store, check=_allow)
    monkeypatch.setenv("POD_FILES_ENABLED", "1")
    monkeypatch.setenv("POD_ACCOUNT_GENERATION", "1")
    monkeypatch.setenv("POD_WIKI_LIBRARY_ID", "wake-lib-01")
    monkeypatch.setenv(
        byoc_key_custody.KMS_KEY_ENV, "projects/p/locations/l/keyRings/r/cryptoKeys/k"
    )
    monkeypatch.delenv(WIKI_KEYRING_WRITE_V2_ENV, raising=False)
    monkeypatch.delenv(WIKI_KEYRING_EAGER_MIGRATE_ENV, raising=False)
    monkeypatch.setattr(pod_runtime, "_library", files_lib)
    monkeypatch.setattr(pod_runtime, "_wiki_library", None)
    monkeypatch.setattr(pod_runtime, "_draining", False)
    monkeypatch.setattr(byoc_key_custody, "resolve_pod_log_key", lambda: raw_key)

    # Phase 1 (default disabled / unset): HWK2 reader reads legacy v1 WITHOUT destructive re-key,
    # keeping rollback to the previous pod image 100% safe.
    with pod_runtime.files_access(_allow, manage=_allow):
        async with pod_runtime.wiki_operation(mutation=False) as wiki:
            head, _ = await wiki._read_json(wiki._head_path(page_id))
            assert head is not None
            assert head["key_version"] == 1
            assert "content_key_b64" in head
            assert await store.get(old_blob_paths[0]) is not None
            page = await wiki.read_page(page_id)
            assert "Ethiopian pour-over" in page["body"]
            disabled_direct = await pod_runtime.ensure_wiki_keyring_migrated_on_wake(wiki)
            assert disabled_direct == {"status": "disabled", "migrated_count": 0}

        disabled_hook = await pod_runtime.wake_migrate_pod_wiki_keyring()
        assert disabled_hook == {"status": "disabled", "migrated_count": 0}

    # Phase 2 (operator enables HUSSH_WIKI_KEYRING_EAGER_MIGRATE=1): first wake converts cleanly.
    monkeypatch.setenv("HUSSH_WIKI_KEYRING_EAGER_MIGRATE", "1")
    monkeypatch.setattr(pod_runtime, "_wiki_library", None)
    with pod_runtime.files_access(_allow, manage=_allow):
        async with pod_runtime.wiki_operation(mutation=False) as wiki:
            head, _ = await wiki._read_json(wiki._head_path(page_id))
            assert head is not None
            assert head["key_version"] == 2
            assert "content_key_b64" not in head
            assert await store.get(old_blob_paths[0]) is None
            page = await wiki.read_page(page_id)
            assert "Ethiopian pour-over" in page["body"]

    # Explicit wake_migrate_pod_wiki_keyring(force=True) works even when env toggle is unset/0.
    force_store = FilesLocalStore(str(tmp_path / "pod_wake_force"))
    force_store.verify_bucket = _verify_bucket  # type: ignore[attr-defined]
    force_seeder = WikiLibrary(
        owner="owner_wake_force",
        key=raw_key,
        store=force_store,
        check=_allow,
        account_generation=1,
        library_id="wake-lib-force",
    )
    force_page_id = "wpg_2000000000000003"
    await _seed_legacy_v1_wiki_page(
        force_seeder,
        page_id=force_page_id,
        title="Forced Wake Page",
        folder="prefs",
        revisions=[("Tea note", "Drinks sencha green tea.")],
    )
    monkeypatch.delenv(WIKI_KEYRING_WRITE_V2_ENV, raising=False)
    monkeypatch.delenv(WIKI_KEYRING_EAGER_MIGRATE_ENV, raising=False)
    monkeypatch.setenv("POD_WIKI_LIBRARY_ID", "wake-lib-force")
    monkeypatch.setattr(
        pod_runtime,
        "_library",
        FilesLibrary(owner="owner_wake_force", key=raw_key, store=force_store, check=_allow),
    )
    monkeypatch.setattr(pod_runtime, "_wiki_library", None)
    with pod_runtime.files_access(_allow, manage=_allow):
        forced_receipt = await pod_runtime.wake_migrate_pod_wiki_keyring(force=True)
        assert forced_receipt["status"] == "completed"
        assert forced_receipt["migrated_count"] == 1
        assert forced_receipt["migrated_page_ids"] == [force_page_id]
        async with pod_runtime.wiki_operation(mutation=False) as force_wiki:
            force_head, _ = await force_wiki._read_json(force_wiki._head_path(force_page_id))
            assert force_head is not None
            assert force_head["key_version"] == 2
            assert "content_key_b64" not in force_head
            assert "sencha green tea" in (await force_wiki.read_page(force_page_id))["body"]


@pytest.mark.asyncio
async def test_kgp_q10_legacy_v1_migration_isolates_damaged_page_and_converts_healthy_pages(
    tmp_path: Path,
) -> None:
    master_key = b"\x53" * 32
    store = FilesLocalStore(str(tmp_path / "mig_damaged_isolation"))
    wiki = WikiLibrary(owner="owner-damaged-iso", key=master_key, store=store, check=_allow)

    healthy_a = "wpg_3000000000000001"
    damaged_b = "wpg_3000000000000002"
    healthy_c = "wpg_3000000000000003"

    _, old_blobs_a = await _seed_legacy_v1_wiki_page(
        wiki,
        page_id=healthy_a,
        title="Healthy Alpha",
        folder="notes",
        revisions=[("Alpha summary", "Healthy legacy content alpha.")],
    )
    _, old_blobs_b = await _seed_legacy_v1_wiki_page(
        wiki,
        page_id=damaged_b,
        title="Tampered Beta",
        folder="notes",
        revisions=[("Beta summary", "Will be tampered before migration.")],
    )
    _, old_blobs_c = await _seed_legacy_v1_wiki_page(
        wiki,
        page_id=healthy_c,
        title="Healthy Gamma",
        folder="notes",
        revisions=[("Gamma summary", "Healthy legacy content gamma.")],
    )

    # Corrupt/tamper with damaged_b's legacy revision ciphertext on disk before migration.
    damaged_rev_disk = tmp_path / "mig_damaged_isolation" / old_blobs_b[0]
    original_rev_bytes = bytearray(damaged_rev_disk.read_bytes())
    original_rev_bytes[-1] ^= 0xFF
    tampered_rev_bytes = bytes(original_rev_bytes)
    damaged_rev_disk.write_bytes(tampered_rev_bytes)

    damaged_head_path = wiki._head_path(damaged_b)
    damaged_head_disk = tmp_path / "mig_damaged_isolation" / damaged_head_path
    original_damaged_head_bytes = damaged_head_disk.read_bytes()

    receipt = await wiki.migrate_legacy_v1_pages_to_keyring()
    assert receipt["status"] == "partial"
    assert receipt["migrated_count"] == 2
    assert receipt["migrated_page_ids"] == sorted([healthy_a, healthy_c])
    assert receipt["skipped_damaged_page_ids"] == [damaged_b]
    assert damaged_b not in receipt["migrated_page_ids"]

    # Healthy pages converted cleanly to HWK2 and remain readable after cold reopen.
    cold = WikiLibrary(owner="owner-damaged-iso", key=master_key, store=store, check=_allow)
    for pid, expected_text, old_blobs in (
        (healthy_a, "Healthy legacy content alpha.", old_blobs_a),
        (healthy_c, "Healthy legacy content gamma.", old_blobs_c),
    ):
        head, _ = await cold._read_json(cold._head_path(pid))
        assert head is not None
        assert head["key_version"] == 2
        assert head["key_epoch"] == 1
        assert "content_key_b64" not in head
        assert await store.get(old_blobs[0]) is None
        assert expected_text in (await cold.read_page(pid))["body"]

    # Damaged page was NOT marked migrated and its original raw head + ciphertext stay untouched.
    assert damaged_rev_disk.read_bytes() == tampered_rev_bytes
    assert damaged_head_disk.read_bytes() == original_damaged_head_bytes
    damaged_head_after, _ = await cold._read_json(damaged_head_path)
    assert damaged_head_after is not None
    assert damaged_head_after["key_version"] == 1
    assert "content_key_b64" in damaged_head_after
    assert (damaged_b, 1) not in cold._keyring_deks

    # Durable migration checkpoint MUST NOT be stamped completed while damaged page remains.
    ckpt, _ = await cold.read_named_checkpoint("keyring_v2_migration")
    assert ckpt is None

    # Re-running migration stays idempotent and keeps isolating the damaged page.
    retry = await cold.migrate_legacy_v1_pages_to_keyring()
    assert retry["status"] == "partial"
    assert retry["migrated_count"] == 0
    assert retry["skipped_damaged_page_ids"] == [damaged_b]


@pytest.mark.asyncio
async def test_kgp_q10_legacy_v1_migration_converts_trashed_pages_for_uniform_shredding(
    tmp_path: Path,
) -> None:
    master_key = b"\x64" * 32
    store = FilesLocalStore(str(tmp_path / "mig_trashed_uniform"))
    wiki = WikiLibrary(owner="owner-trashed-mig", key=master_key, store=store, check=_allow)

    active_pid = "wpg_4000000000000001"
    trashed_pid = "wpg_4000000000000002"

    await _seed_legacy_v1_wiki_page(
        wiki,
        page_id=active_pid,
        title="Active Legacy Note",
        folder="notes",
        revisions=[("Active summary", "Active page body stays live.")],
    )
    trashed_legacy_key, trashed_old_blobs = await _seed_legacy_v1_wiki_page(
        wiki,
        page_id=trashed_pid,
        title="Trashed Legacy Secret",
        folder="archive",
        revisions=[("Trashed summary", "SENSITIVE-TRASHED-LEGACY-BODY-7744")],
        state="trashed",
        extra_head_fields={
            "trashed_at": 1766000000000,
            "trashed_reason": "owner_cleanup",
        },
    )

    receipt = await wiki.migrate_legacy_v1_pages_to_keyring()
    assert receipt["status"] == "completed"
    assert receipt["migrated_count"] == 2
    assert receipt["migrated_page_ids"] == sorted([active_pid, trashed_pid])
    assert receipt["skipped_damaged_page_ids"] == []

    # Trashed page MUST convert to HWK2 in place while preserving its trashed state & metadata.
    trashed_head, _ = await wiki._read_json(wiki._head_path(trashed_pid))
    assert trashed_head is not None
    assert trashed_head["state"] == "trashed"
    assert trashed_head["trashed_at"] == 1766000000000
    assert trashed_head["trashed_reason"] == "owner_cleanup"
    assert trashed_head["key_version"] == 2
    assert trashed_head["key_epoch"] == 1
    assert "content_key_b64" not in trashed_head
    assert await store.get(trashed_old_blobs[0]) is None

    # Trashed page remains hidden from normal listings and reads while trashed.
    assert [p["page_id"] for p in await wiki.list_pages()] == [active_pid]
    with pytest.raises(WikiRefused, match="WIKI_NOT_FOUND"):
        await wiki.read_page(trashed_pid)

    # Migrated HWK2 revision blob is openable via the new keyring DEK (enabling restore)
    # and cryptographically independent of the retired legacy v1 deterministic key.
    new_rev_path = wiki._revision_path(trashed_head["revision_ids"]["1"])
    migrated_cipher = await store.get(new_rev_path)
    assert migrated_cipher is not None
    migrated_dek = wiki._keyring_deks[(trashed_pid, 1)]
    restored_preview = open_revision_with_page_key(
        migrated_cipher,
        page_content_key=migrated_dek,
        owner=wiki.owner,
        account_generation=wiki.account_generation,
        library_id=wiki.library_id,
        path=new_rev_path,
    )
    assert "SENSITIVE-TRASHED-LEGACY-BODY-7744" in restored_preview.body
    with pytest.raises(WikiRefused, match="WIKI_INTEGRITY_FAILURE"):
        open_revision_with_page_key(
            migrated_cipher,
            page_content_key=trashed_legacy_key,
            owner=wiki.owner,
            account_generation=wiki.account_generation,
            library_id=wiki.library_id,
            path=new_rev_path,
        )

    # Permanently purge/shred the trashed page -> uniform HWK2 keyring erasure makes retained
    # ciphertext irreversibly unreadable even to a holder of the owner's master key!
    head_disk_before_purge = await store.get(wiki._head_path(trashed_pid))
    assert head_disk_before_purge is not None
    forgotten = await wiki.forget_page(trashed_pid, idempotency_key="purge-trashed")
    assert forgotten["key_destroyed"] is True
    assert (trashed_pid, 1) not in wiki._keyring_deks
    assert await store.get(new_rev_path) is None

    for wrong_key in (
        master_key,
        trashed_legacy_key,
        wiki._derive_legacy_v1_page_content_key(trashed_pid, 1),
    ):
        with pytest.raises(WikiRefused, match="WIKI_INTEGRITY_FAILURE"):
            open_revision_with_page_key(
                migrated_cipher,
                page_content_key=wrong_key,
                owner=wiki.owner,
                account_generation=wiki.account_generation,
                library_id=wiki.library_id,
                path=new_rev_path,
            )

    # Even if an out-of-band backup replays the trashed head & v2 blob on disk, cold reopen fails closed!
    (tmp_path / "mig_trashed_uniform" / wiki._head_path(trashed_pid)).write_bytes(
        head_disk_before_purge
    )
    (tmp_path / "mig_trashed_uniform" / new_rev_path).write_bytes(migrated_cipher)
    cold = WikiLibrary(owner="owner-trashed-mig", key=master_key, store=store, check=_allow)
    with pytest.raises(WikiRefused, match="WIKI_KEY_ERASED"):
        await cold.read_page(trashed_pid)
    assert (trashed_pid, 1) not in cold._keyring_deks


@pytest.mark.asyncio
async def test_kgp_q10_three_step_zero_downtime_rollback_compatibility(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Prove the 3-step zero-downtime HWK2 rollout keeps Phase-1 rollback 100% readable."""
    monkeypatch.delenv(WIKI_KEYRING_WRITE_V2_ENV, raising=False)
    monkeypatch.delenv(WIKI_KEYRING_EAGER_MIGRATE_ENV, raising=False)

    assert wiki_keyring_write_v2_enabled() is False
    assert wiki_keyring_eager_migrate_enabled() is False

    def _origin_dev_head_key(head: dict[str, object]) -> bytes:
        """Exact origin/dev WikiLibrary._head_key contract: requires 32-byte content_key_b64."""
        try:
            key = base64.b64decode(str(head["content_key_b64"]), validate=True)
        except Exception as exc:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409) from exc
        if len(key) != 32:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409)
        return key

    master_key = b"\x5a" * 32
    store = FilesLocalStore(str(tmp_path / "wiki_rollback_compat"))
    wiki_step1 = WikiLibrary(owner="owner-rollback", key=master_key, store=store, check=_allow)
    assert wiki_step1.write_v2_keyring is False

    # Step 1 (both toggles OFF): create single page, batch pages, and rotate a page key.
    single_page = await wiki_step1.create_page(
        page_id="wpg_5000000000000001",
        title="Step 1 Single Page",
        folder="notes",
        tldr="Created during Step 1 rollback window",
        body="Step 1 single-page body stays readable after rollback.",
        idempotency_key="rb-single-1",
    )
    batch_res = await wiki_step1.commit_synthesis_batch(
        items=[
            {
                "page_id": "wpg_5000000000000002",
                "expected_revision": 0,
                "title": "Step 1 Batch Alpha",
                "folder": "notes",
                "tldr": "Batch page alpha",
                "body": "Step 1 batch alpha body.",
            },
            {
                "page_id": "wpg_5000000000000003",
                "expected_revision": 0,
                "title": "Step 1 Batch Beta",
                "folder": "notes",
                "tldr": "Batch page beta",
                "body": "Step 1 batch beta body.",
            },
        ],
        idempotency_key="rb-batch-1",
    )
    assert batch_res["state"] == "finalized"

    rot_v1 = await wiki_step1.rotate_page_content_key_and_prune_history(
        single_page["page_id"],
        idempotency_key="rb-rot-v1-1",
    )
    assert rot_v1["key_version"] == 1
    assert rot_v1["old_key_epoch"] == 0
    assert rot_v1["new_key_epoch"] == 1
    assert rot_v1["key_destroyed"] is True
    assert rot_v1["shredded_key_slots"] == 0

    # Zero HWK2 keyring blob should be written during Step 1 v1 operations.
    assert await store.get(wiki_step1._keyring_path()) is None

    # Every Step-1 head MUST carry key_version == 1 + valid 32-byte content_key_b64 readable
    # by the exact origin/dev _head_key reader!
    step1_expected_bodies = {
        "wpg_5000000000000001": "Step 1 single-page body stays readable after rollback.",
        "wpg_5000000000000002": "Step 1 batch alpha body.",
        "wpg_5000000000000003": "Step 1 batch beta body.",
    }
    for pid, expected_body in step1_expected_bodies.items():
        head, _ = await wiki_step1._read_json(wiki_step1._head_path(pid))
        assert head is not None
        assert head["key_version"] == 1
        assert "content_key_b64" in head
        origin_dev_key = _origin_dev_head_key(head)
        rev_id = head["revision_ids"][str(head["revision"])]
        rev_path = wiki_step1._revision_path(rev_id)
        raw_cipher = await store.get(rev_path)
        assert raw_cipher is not None
        opened = open_revision_with_page_key(
            raw_cipher,
            page_content_key=origin_dev_key,
            owner=wiki_step1.owner,
            account_generation=wiki_step1.account_generation,
            library_id=wiki_step1.library_id,
            path=rev_path,
        )
        assert expected_body in opened.body

    # Negative control: origin/dev _head_key MUST reject a v2 head missing content_key_b64!
    wiki_v2_writer = WikiLibrary(
        owner="owner-rollback",
        key=master_key,
        store=store,
        check=_allow,
        write_v2_keyring=True,
    )
    preexisting_v2 = await wiki_v2_writer.create_page(
        page_id="wpg_5000000000000004",
        title="Existing HWK2 Page",
        folder="notes",
        tldr="Preexisting v2 page",
        body="Already encrypted under HWK2 random-salt DEK.",
        idempotency_key="rb-v2-pre-1",
    )
    preexisting_v2_head, _ = await wiki_v2_writer._read_json(
        wiki_v2_writer._head_path(preexisting_v2["page_id"])
    )
    assert preexisting_v2_head is not None
    assert preexisting_v2_head["key_version"] == 2
    assert "content_key_b64" not in preexisting_v2_head
    with pytest.raises(WikiRefused, match="WIKI_SCHEMA_INVALID"):
        _origin_dev_head_key(preexisting_v2_head)

    # New WikiLibrary with BOTH toggles OFF reads BOTH Step-1 v1 pages AND v2 pages seamlessly,
    # and editing/rotating an already-v2 page NEVER downgrades it to v1!
    cold_step1 = WikiLibrary(owner="owner-rollback", key=master_key, store=store, check=_allow)
    assert cold_step1.write_v2_keyring is False
    for pid, expected_body in step1_expected_bodies.items():
        assert expected_body in (await cold_step1.read_page(pid))["body"]
    assert (
        "Already encrypted under HWK2 random-salt DEK."
        in (await cold_step1.read_page(preexisting_v2["page_id"]))["body"]
    )
    edited_v2 = await cold_step1.edit_page(
        preexisting_v2["page_id"],
        expected_revision=1,
        body="Updated while Step-1 flag is off, still v2.",
        idempotency_key="rb-v2-edit-1",
    )
    assert edited_v2["revision"] == 2
    rot_existing_v2 = await cold_step1.rotate_page_content_key_and_prune_history(
        preexisting_v2["page_id"],
        idempotency_key="rb-v2-rot-while-step1",
    )
    assert rot_existing_v2["key_version"] == 2
    assert rot_existing_v2["shredded_key_slots"] >= 1
    still_v2_head, _ = await cold_step1._read_json(cold_step1._head_path(preexisting_v2["page_id"]))
    assert still_v2_head is not None
    assert still_v2_head["key_version"] == 2
    assert "content_key_b64" not in still_v2_head

    # Step 2: flip HUSSH_WIKI_KEYRING_WRITE_V2=1 -> new creates, batches, and rotations write v2!
    monkeypatch.setenv(WIKI_KEYRING_WRITE_V2_ENV, "1")
    assert wiki_keyring_write_v2_enabled() is True
    assert wiki_keyring_eager_migrate_enabled() is False

    wiki_step2 = WikiLibrary(owner="owner-rollback", key=master_key, store=store, check=_allow)
    assert wiki_step2.write_v2_keyring is True

    step2_single = await wiki_step2.create_page(
        page_id="wpg_5000000000000005",
        title="Step 2 V2 Single",
        folder="notes",
        tldr="Created under WRITE_V2=1",
        body="Step 2 single v2 secret payload.",
        idempotency_key="rb-s2-single-1",
    )
    step2_batch = await wiki_step2.commit_synthesis_batch(
        items=[
            {
                "page_id": "wpg_5000000000000006",
                "expected_revision": 0,
                "title": "Step 2 V2 Batch",
                "folder": "notes",
                "tldr": "Batch created under WRITE_V2=1",
                "body": "Step 2 batch v2 payload.",
            }
        ],
        idempotency_key="rb-s2-batch-1",
    )
    assert step2_batch["state"] == "finalized"

    # Rotating a Step-1 v1 page under Step 2 upgrades it to HWK2 v2 (zero content_key_b64).
    rot_upgrade = await wiki_step2.rotate_page_content_key_and_prune_history(
        "wpg_5000000000000002",
        idempotency_key="rb-s2-rot-upgrade-1",
    )
    assert rot_upgrade["key_version"] == 2
    assert rot_upgrade["key_destroyed"] is True

    for v2_pid in (step2_single["page_id"], "wpg_5000000000000006", "wpg_5000000000000002"):
        v2_head, _ = await wiki_step2._read_json(wiki_step2._head_path(v2_pid))
        assert v2_head is not None
        assert v2_head["key_version"] == 2
        assert "content_key_b64" not in v2_head
        with pytest.raises(WikiRefused, match="WIKI_SCHEMA_INVALID"):
            _origin_dev_head_key(v2_head)

    # Prove irreversible shredding on Step-2 v2 rotation (prior v2 ciphertext unrecoverable).
    s2_head_before, _ = await wiki_step2._read_json(wiki_step2._head_path(step2_single["page_id"]))
    assert s2_head_before is not None
    s2_old_rev_path = wiki_step2._revision_path(s2_head_before["revision_ids"]["1"])
    s2_old_cipher = await store.get(s2_old_rev_path)
    assert s2_old_cipher is not None
    s2_rot = await wiki_step2.rotate_page_content_key_and_prune_history(
        step2_single["page_id"],
        idempotency_key="rb-s2-shred-1",
    )
    assert s2_rot["key_version"] == 2
    assert s2_rot["key_destroyed"] is True
    assert s2_rot["shredded_key_slots"] == 1
    assert (step2_single["page_id"], 0) not in wiki_step2._keyring_deks
    new_s2_dek = wiki_step2._keyring_deks[(step2_single["page_id"], 1)]
    for wrong_key in (
        new_s2_dek,
        master_key,
        wiki_step2._derive_legacy_v1_page_content_key(step2_single["page_id"], 0),
    ):
        with pytest.raises(WikiRefused, match="WIKI_INTEGRITY_FAILURE"):
            open_revision_with_page_key(
                s2_old_cipher,
                page_content_key=wrong_key,
                owner=wiki_step2.owner,
                account_generation=wiki_step2.account_generation,
                library_id=wiki_step2.library_id,
                path=s2_old_rev_path,
            )

    # Untouched Step-1 v1 pages remain v1 until Step 3 eager migration runs.
    untouched_head, _ = await wiki_step2._read_json(wiki_step2._head_path("wpg_5000000000000003"))
    assert untouched_head is not None
    assert untouched_head["key_version"] == 1
    assert "content_key_b64" in untouched_head

    # Step 3: HUSSH_WIKI_KEYRING_EAGER_MIGRATE=1 implies HWK2 writer even if WRITE_V2 is unset,
    # and converts remaining Step-1 v1 pages into HWK2.
    monkeypatch.delenv(WIKI_KEYRING_WRITE_V2_ENV, raising=False)
    monkeypatch.setenv(WIKI_KEYRING_EAGER_MIGRATE_ENV, "1")
    assert wiki_keyring_eager_migrate_enabled() is True
    assert wiki_keyring_write_v2_enabled() is True

    wiki_step3 = WikiLibrary(owner="owner-rollback", key=master_key, store=store, check=_allow)
    assert wiki_step3.write_v2_keyring is True
    step3_mig = await wiki_step3.migrate_legacy_v1_pages_to_keyring()
    assert step3_mig["status"] == "completed"
    assert sorted(step3_mig["migrated_page_ids"]) == [
        "wpg_5000000000000001",
        "wpg_5000000000000003",
    ]
    for pid in ("wpg_5000000000000001", "wpg_5000000000000003"):
        migrated_head, _ = await wiki_step3._read_json(wiki_step3._head_path(pid))
        assert migrated_head is not None
        assert migrated_head["key_version"] == 2
        assert "content_key_b64" not in migrated_head
        assert step1_expected_bodies[pid] in (await wiki_step3.read_page(pid))["body"]


# ---------------------------------------------------------------------------
# 4. KGP Q8 — Durable Erase-Wins File Tombstones Blocking Snapshot Replay
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_kgp_q8_durable_file_tombstones_block_snapshot_resurrection(
    tmp_path: Path,
) -> None:
    root_dir = tmp_path / "pod_files_store"
    backup_dir = tmp_path / "snapshot_backup"
    lib = FilesLibrary(
        owner="owner-q8",
        key=b"E" * 32,
        store=FilesLocalStore(str(root_dir)),
        check=_allow,
    )

    survivor = await _upload_file(
        lib, "keep-forever.txt", b"live survivor payload", request_id="q8-keep-01"
    )
    victim = await _upload_file(
        lib, "confidential-medical.txt", b"sensitive patient dossier", request_id="q8-victim-01"
    )
    folder = await lib.create(
        name="ArchivedTaxes", parent="root", size=0, request_id="q8-folder-01", folder=True
    )
    nested = await _upload_file(
        lib, "tax-2025.txt", b"nested tax return", parent=folder["id"], request_id="q8-nested-01"
    )

    # Take an exact storage snapshot BEFORE purging victim and folder.
    shutil.copytree(root_dir, backup_dir)

    # Trash and permanently purge victim + folder (and its nested child).
    v_trash = await lib.mutate(
        victim["id"], revision=victim["revision"], operation="trash", confirmed=True
    )
    await lib.purge(victim["id"], revision=v_trash["revision"])
    f_trash = await lib.mutate(
        folder["id"], revision=folder["revision"], operation="trash", confirmed=True
    )
    await lib.purge(folder["id"], revision=f_trash["revision"])

    # Durable tombstones MUST exist with opaque filenames and zero plaintext leaks.
    tomb_paths = list((root_dir / "tombstones" / "files").glob("*.bin"))
    assert len(tomb_paths) == 3  # victim + folder + nested child
    for p in root_dir.rglob("*.bin"):
        raw_bytes = p.read_bytes().lower()
        assert b"confidential-medical" not in raw_bytes
        assert b"archivedtaxes" not in raw_bytes
        assert b"tax-2025" not in raw_bytes
        for erased_id in (victim["id"], folder["id"], nested["id"]):
            assert erased_id not in str(p)

    # Simulate stale backup/snapshot replay restoring old entries, chunks, and folder hints!
    for rel_prefix in ("entries", "chunks", "folders"):
        src_sub = backup_dir / rel_prefix
        dst_sub = root_dir / rel_prefix
        if src_sub.exists():
            shutil.copytree(src_sub, dst_sub, dirs_exist_ok=True)

    # Cold-reopen FilesLibrary after snapshot replay: erase-wins tombstones MUST hold!
    cold = FilesLibrary(
        owner="owner-q8",
        key=b"E" * 32,
        store=FilesLocalStore(str(root_dir)),
        check=_allow,
    )
    for erased_id in (victim["id"], folder["id"], nested["id"]):
        assert await cold.is_tombstoned(erased_id) is True
        with pytest.raises(FilesRefused, match="FILES_NOT_FOUND"):
            await cold.stat(erased_id)
        with pytest.raises(FilesRefused, match="FILES_TOMBSTONED"):
            await cold.mutate(erased_id, revision=1, operation="rename", name="revived.txt")

    with pytest.raises(FilesRefused, match="FILES_TOMBSTONED"):
        await cold.read_chunk(victim["id"], 0)
    with pytest.raises(FilesRefused, match="FILES_TOMBSTONED"):
        await cold.read_chunk(nested["id"], 0)
    with pytest.raises(FilesRefused, match="FILES_TOMBSTONED"):
        await cold.replace_content(victim["id"], revision=2, data=b"rewrite")
    with pytest.raises(FilesRefused, match="FILES_TOMBSTONED"):
        await cold.create(
            name="confidential-medical.txt", parent="root", size=5, request_id="q8-victim-01"
        )
    with pytest.raises(FilesRefused, match="FILES_FOLDER_UNAVAILABLE"):
        await cold.create(
            name="new-in-dead-folder.txt", parent=folder["id"], size=5, request_id="q8-new-in-dead"
        )

    # Listings, index repair, and usage scans MUST exclude replayed tombstoned entries.
    root_listing = await cold.list_folder("root")
    assert [e["id"] for e in root_listing["entries"]] == [survivor["id"]]
    assert (await cold.list_folder("root", trash=True))["entries"] == []
    repaired = await cold.rebuild_index_page()
    assert repaired["repaired"] == 1
    usage = await cold.usage_page()
    assert usage["files"] == 1
    assert usage["bytes"] == len(b"live survivor payload")

    # Positive control: live survivor stays readable!
    assert await cold.read_chunk(survivor["id"], 0) == b"live survivor payload"

    # Re-running purge on a replayed tombstoned file drains replayed artifacts & keeps tombstone.
    drained = await cold.purge(victim["id"], revision=0)
    assert drained["files"] == 1
    assert await cold.is_tombstoned(victim["id"]) is True


# ---------------------------------------------------------------------------
# 5. KGP Q2 & Q3 — Atomic Private Reclassification + Active Grant Pinning
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_kgp_q2_q3_atomic_private_reclassification_grant_pinning_and_sibling_preservation(
    tmp_path: Path,
) -> None:
    wiki = WikiLibrary(
        owner="owner-q2",
        key=b"R" * 32,
        store=FilesLocalStore(str(tmp_path / "wiki")),
        check=_allow,
    )
    proj = WikiProjectionEngine(wiki)
    writer = WikiKnowledgeWriter(wiki)
    migrator = WikiOwnerMigrator(wiki)

    src = await wiki.register_source(
        WikiSourceRef(
            source_id="wsr_0000000000000021",
            kind="chat_turn",
            locator="thread:q2:turn:1",
            content_sha256="a" * 64,
            observed_at="2026-12-20",
            consent_derived=False,
        ),
        idempotency_key="q2-src-1",
    )

    sibling_claim = WikiClaim(
        claim_id="wcl_0000000000000201",
        statement="Prefers window seats on long-haul flights.",
        status="active",
        observed_at="2026-12-20",
        confidence=0.95,
        source_ids=(src["source_id"],),
    )
    sensitive_claim = WikiClaim(
        claim_id="wcl_0000000000000202",
        statement="Private clinic intake code CLINIC-8842 at Harbor Health.",
        status="active",
        observed_at="2026-12-29",
        confidence=0.95,
        source_ids=(src["source_id"],),
    )
    page = await wiki.create_page(
        title="Travel and Logistics",
        folder="personal",
        tldr="Travel preferences and logistics.",
        body=(
            "## Preferences\n\n"
            f"- {sibling_claim.statement} ({sibling_claim.claim_id})\n"
            f"- {sensitive_claim.statement} ({sensitive_claim.claim_id})\n"
        ),
        claims=[sibling_claim.to_dict(), sensitive_claim.to_dict()],
        source_ids=[src["source_id"]],
        idempotency_key="q2-page-1",
    )
    await writer.refresh_hot_digest()

    # Materialize a PKM projection receipt for the misclassified sensitive fact.
    receipt = await proj.derive_projection(
        page_id=page["page_id"],
        claim_id=sensitive_claim.claim_id,
        target_domain="health",
        json_path="clinic.intake_code",
        idempotency_key="q2-proj-1",
    )
    assert receipt["state"] == "materialized"
    assert receipt["exposure_eligibility"] is True

    # Fail-closed check 1: active_recipient_count > 0 -> PKM_GRANT_PINNED, ZERO mutation!
    with pytest.raises(WikiRefused, match="PKM_GRANT_PINNED"):
        await migrator.reclassify_to_private(
            domain="health",
            json_path="clinic.intake_code",
            page_id=page["page_id"],
            claim_id=sensitive_claim.claim_id,
            idempotency_key="q2-reclass-blocked-1",
            active_recipient_count=1,
            check_live_grants=False,
        )

    # Fail-closed check 2: protected_scopes matches domain -> PKM_GRANT_PINNED!
    with pytest.raises(WikiRefused, match="PKM_GRANT_PINNED"):
        await migrator.reclassify_to_private(
            domain="health",
            json_path="clinic.intake_code",
            page_id=page["page_id"],
            claim_id=sensitive_claim.claim_id,
            idempotency_key="q2-reclass-blocked-2",
            protected_scopes={"attr.health.*"},
            check_live_grants=False,
        )

    # Fail-closed check 3: active_grant_checker returns True -> PKM_GRANT_PINNED!
    with pytest.raises(WikiRefused, match="PKM_GRANT_PINNED"):
        await migrator.reclassify_to_private(
            domain="health",
            json_path="clinic.intake_code",
            page_id=page["page_id"],
            claim_id=sensitive_claim.claim_id,
            idempotency_key="q2-reclass-blocked-3",
            active_grant_checker=lambda d: d == "health",
            check_live_grants=False,
        )

    # Confirm ZERO partial mutation occurred during all 3 blocked calls.
    unchanged_page = await wiki.read_page(page["page_id"])
    assert unchanged_page["revision"] == 1
    assert any(
        c["claim_id"] == sensitive_claim.claim_id and c["status"] == "active"
        for c in unchanged_page["claims"]
    )
    assert await wiki.get_owner_private_fact("health", "clinic.intake_code") is None
    unchanged_receipt = await wiki.get_projection_receipt(receipt["receipt_id"])
    assert unchanged_receipt["state"] == "materialized"

    # Revoke grant -> atomic reclassify_to_private succeeds cleanly!
    hook_calls: list[dict] = []

    async def _downgrade_hook(**kwargs) -> None:
        hook_calls.append(dict(kwargs))

    outcome = await migrator.reclassify_to_private(
        domain="health",
        json_path="clinic.intake_code",
        page_id=page["page_id"],
        claim_id=sensitive_claim.claim_id,
        idempotency_key="q2-reclass-commit-1",
        active_recipient_count=0,
        protected_scopes=set(),
        check_live_grants=False,
        pkm_downgrade_hook=_downgrade_hook,
    )
    assert outcome["status"] == "reclassified_private"
    assert outcome["retracted_claim_ids"] == [sensitive_claim.claim_id]
    assert outcome["local_only"] is True
    assert outcome["projection_state"] == "private_candidate"
    assert outcome["exposure_eligibility"] is False
    assert len(outcome["downgraded_receipts"]) == 1
    downgraded_rec = outcome["downgraded_receipts"][0]
    assert downgraded_rec["state"] == "private_candidate"
    assert downgraded_rec["local_only"] is True
    assert downgraded_rec["exposure_eligibility"] is False
    assert len(hook_calls) == 1
    assert hook_calls[0]["local_only"] is True

    # Downgraded local_only receipt CANNOT be re-promoted to materialized!
    with pytest.raises(WikiRefused, match="WIKI_PROJECTION_NOT_CONFIRMABLE"):
        await proj.confirm_candidate_projection(
            downgraded_rec["receipt_id"], idempotency_key="bad-promote"
        )

    # Sensitive fact is scrubbed from ordinary Wiki search, hot digest, and recall tools...
    assert await wiki.search("CLINIC-8842") == []
    hot = await wiki.read_hot_digest()
    assert "CLINIC-8842" not in hot
    recalled = await execute_pod_wiki_tool(wiki, "read_wiki_page", {"page_id": page["page_id"]})
    assert recalled["status"] == "ok"
    assert "CLINIC-8842" not in json.dumps(recalled)

    # ...WHILE the ordinary sibling fact remains 100% active and searchable!
    assert "window seats" in hot
    sibling_hits = await wiki.search("window seats")
    assert len(sibling_hits) == 1
    assert sibling_hits[0]["page_id"] == page["page_id"]
    assert any(
        c["claim_id"] == sibling_claim.claim_id and c["status"] == "active"
        for c in recalled["claims"]
    )

    # Owner-private encrypted fact IS recallable ONLY after owner verification!
    with pytest.raises(WikiRefused, match="WIKI_OWNER_VERIFICATION_REQUIRED"):
        await wiki.recall_owner_private_facts("CLINIC-8842", verify_owner=lambda _u: False)

    private_hits = await wiki.recall_owner_private_facts(
        "CLINIC-8842", verify_owner=lambda uid: uid == "owner-q2"
    )
    assert len(private_hits) == 1
    assert "CLINIC-8842" in str(private_hits[0]["value"])
    assert private_hits[0]["local_only"] is True
    assert private_hits[0]["exposure_eligibility"] is False

    # Verify tombstone recorded with reclassified_private reason code.
    tbs = await wiki.list_tombstones()
    assert any(
        tb["target_id"] == sensitive_claim.claim_id and tb["reason_code"] == "reclassified_private"
        for tb in tbs
    )


# ---------------------------------------------------------------------------
# 6. KGP Q4 — Pinned-Page & Pinned-Folder Priority in 8,000-Char Hot Digest
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_kgp_q4_pinned_page_and_folder_priority_survive_8000_char_hot_digest_overflow(
    tmp_path: Path,
) -> None:
    wiki = WikiLibrary(
        owner="owner-q4",
        key=b"P" * 32,
        store=FilesLocalStore(str(tmp_path / "wiki")),
        check=_allow,
    )
    writer = WikiKnowledgeWriter(wiki)

    # Seed TWO old, alphabetically-last critical pages (would be evicted under BOTH alpha & recency!).
    allergy_page = await wiki.create_page(
        title="Zebra Critical Allergies",
        folder="medical",
        tldr="Severe anaphylactic peanut and penicillin allergies.",
        status_as_of="2025-01-01",
        body="Critical standing allergy alert.",
        claims=[
            WikiClaim(
                claim_id="wcl_0000000000000401",
                statement="Severe anaphylactic allergy to peanuts and penicillin; carry EpiPen.",
                status="active",
                observed_at="2025-01-01",
                confidence=0.99,
                source_ids=(),
            ).to_dict()
        ],
        idempotency_key="q4-allergy-1",
    )
    await wiki.create_page(
        title="Zulu Hard Constraints",
        folder="critical_rules",
        tldr="Never book red-eye flights.",
        status_as_of="2025-01-02",
        body="Hard travel constraint.",
        claims=[
            WikiClaim(
                claim_id="wcl_0000000000000402",
                statement="Hard rule: never schedule flights departing between 11pm and 5am.",
                status="active",
                observed_at="2025-01-02",
                confidence=0.99,
                source_ids=(),
            ).to_dict()
        ],
        idempotency_key="q4-rule-1",
    )

    # Pin one by page_id and one by folder!
    await wiki.pin_page(allergy_page["page_id"])
    await wiki.pin_folder("critical_rules")

    # Seed 30 strictly NEWER, alphabetically-earlier pages to overflow 8,000 chars by > 2x.
    for idx in range(1, 31):
        day = f"2026-12-{min(idx, 28):02d}"
        filler_stmt = (
            f"Routine project note #{idx:02d} documenting weekly sprint checkpoint, "
            f"roadmap milestone review, and quarterly action items for workspace stream {idx:02d}."
        )
        await wiki.create_page(
            title=f"Alpha Routine Stream {idx:02d}",
            folder="projects",
            tldr=f"Weekly update summary for stream {idx:02d} with extended status details.",
            status_as_of=day,
            body=filler_stmt,
            claims=[
                WikiClaim(
                    claim_id=f"wcl_00000000000a{idx:04x}",
                    statement=filler_stmt,
                    status="active",
                    observed_at=day,
                    confidence=0.85,
                    source_ids=(),
                ).to_dict(),
                WikiClaim(
                    claim_id=f"wcl_00000000000b{idx:04x}",
                    statement=f"Follow-up deliverable #{idx:02d} tracked for Q1 engineering review.",
                    status="active",
                    observed_at=day,
                    confidence=0.85,
                    source_ids=(),
                ).to_dict(),
            ],
            idempotency_key=f"q4-filler-{idx:02d}",
        )

    hot = await writer.refresh_hot_digest()
    assert len(hot) <= WIKI_HOT_MAX_CHARS

    # Both pinned pages MUST survive overflow AND precede all unpinned pages!
    assert "Zebra Critical Allergies" in hot
    assert "anaphylactic allergy to peanuts and penicillin" in hot
    assert "Zulu Hard Constraints" in hot
    assert "never schedule flights departing between 11pm and 5am" in hot

    pos_allergy = hot.index("Zebra Critical Allergies")
    pos_rule = hot.index("Zulu Hard Constraints")
    pos_newest_regular = hot.index("Alpha Routine Stream 30")
    assert pos_allergy < pos_newest_regular
    assert pos_rule < pos_newest_regular

    # Newest unpinned pages MUST beat oldest unpinned pages (no alphabetical cliff!).
    assert "Alpha Routine Stream 30" in hot
    assert "Alpha Routine Stream 29" in hot
    assert "Alpha Routine Stream 01" not in hot

    # Negative control: after unpinning, the old pages evict naturally behind the 30 newer pages!
    await wiki.unpin_page(allergy_page["page_id"])
    await wiki.unpin_folder("critical_rules")
    hot_unpinned = await writer.refresh_hot_digest()
    assert len(hot_unpinned) <= WIKI_HOT_MAX_CHARS
    assert "Zebra Critical Allergies" not in hot_unpinned
    assert "Zulu Hard Constraints" not in hot_unpinned
    assert "Alpha Routine Stream 30" in hot_unpinned
