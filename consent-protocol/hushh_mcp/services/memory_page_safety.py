# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Deterministic structural safety and sensitivity boundary helpers for paged memory.

Kept under ``hushh_mcp.services`` so deterministic custody, marker-boundary, and
fail-closed privacy screening stay separated from ADK orchestration adapters in
``hushh_mcp.one_adk``.
"""

from __future__ import annotations

import re

#: Hard-private folders always withheld from default prompts and Feed.
HARD_PRIVATE_MEMORY_FOLDERS = frozenset(
    {"health", "financial", "relationships", "career", "identity"}
)
#: Folders withheld fail-closed by default (including `notes`, unless explicitly labeled `standard`).
PRIVATE_MEMORY_FOLDERS = HARD_PRIVATE_MEMORY_FOLDERS | frozenset({"notes"})

#: Exact standalone app turn-context headers (never matching arbitrary text inside a page).
STRICT_AFTER_MEMORY_RE = re.compile(
    r"(?m)^(?:Recent activity in One today(?:\s*\([^)\r\n]*\):?)?|"
    r"LIVE MIRROR FACTS v1(?:\s*\([^)\r\n]*\))?|"
    r"RECENT UNCONSOLIDATED CHAT TURNS|"
    r"# email_memory\.md)[ \t]*\r?$"
)

#: Deterministic structural markers for sensitive non-credential personal facts.
SENSITIVE_LINE_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Medical / health history, conditions, medications, allergies
    re.compile(
        r"\b(?:osteoarthritis|stent|bypass|blood\s+thinner|aspirin|cardiolog\w*|"
        r"heart\s+disease|kidney\s+safety|renal|allerg(?:y|ies|ic)|prescription|"
        r"diagnosis|diagnosed|surgery|medication|dosage|blood\s+pressure|insulin|diabetes|"
        r"asthma|chemotherapy|biopsy)\b",
        re.I,
    ),
    # Compensation, equity, deposits, financial spend, banking
    re.compile(
        r"(?:\$\s?\d[\d,]*(?:\.\d{1,2})?(?:\s*[kmb])?|\b(?:salary|annual\s+salary|"
        r"base\s+pay|compensation|equity|vesting|stipend|security\s+deposit|"
        r"billing\s+spend|net\s+worth|bank\s+account|routing\s+number|tax\s+return|"
        r"gross/net\s+spend\w*|cloud\s+spend|infrastructure\s+spend\w*)\b|"
        r"\b\d+(?:\.\d+)?%\s*equity\b)",
        re.I,
    ),
    # Immigration, visa, work authorization, DSO / SEVP
    re.compile(
        r"\b(?:f-?1\b|stem\s+opt|opt\s+ead|sevp|i-?983|h-?1b|o-?1\b|eb-?1a|"
        r"green\s+card|e-?verify|dso\b|visa\s+status|biometrics|unemployment\s+days|"
        r"immigration)\b",
        re.I,
    ),
    # Precise home unit or street address
    re.compile(
        r"(?:\b(?:unit|apt|apartment|suite)\s*#?\s*[a-z0-9-]*\d+[a-z0-9-]*\b|"
        r"\b\d{1,5}\s+[a-z0-9.'-]+\s+(?:lane|ln|street|st|avenue|ave|road|rd|"
        r"boulevard|blvd|drive|dr|court|ct|way|place|pl|parkway|pkwy)\b)",
        re.I,
    ),
    # Direct personal/work email addresses or US phone numbers
    re.compile(
        r"(?:\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|"
        r"\b(?:\+1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b)",
        re.I,
    ),
)

REAL_PAGE_MARKER_LINE_RE = re.compile(
    r"^<!--\s*PAGE:\s*[a-z0-9-]+(?:\s*\|[^>\r\n]*)?\s*-->[ \t]*$",
    re.I,
)
MALFORMED_PAGE_BOUNDARY_RE = re.compile(r"(?m)^[ \t]*<!--[ \t]*page[ \t]*:", re.I)
STRUCTURAL_CORE_HEADING_RE = re.compile(
    r"^(?:#\s+(?:memory|identity|soul|style)(?:\.md)?|"
    r"##\s+(?:Facts|Preferences|Commitments|Owner Profile|Context & Work|"
    r"Current Goals|Persona|Operating Principles|Voice & Pacing|Formatting & Punctuation))$",
    re.I,
)
MARKER_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def is_sensitive_memory_line(line: str) -> bool:
    """True when a line carries sensitive non-credential personal details
    (including custom headings, HTML comments, and indented/lowercase fake page markers)."""
    text = line.strip()
    if not text or STRUCTURAL_CORE_HEADING_RE.match(text):
        return False
    return any(pattern.search(text) for pattern in SENSITIVE_LINE_PATTERNS)
