"""Canonical holding asset-class classification shared across Finance import, saved views, and chat.

Mirrored in hushh-webapp/lib/finance/asset-classification.ts so Import, Review,
Saved Portfolio, Allocation, and One Chat always place every security in the
exact same asset bucket.
"""

from __future__ import annotations

import re
from typing import Literal

AssetBucketKey = Literal[
    "cash_equivalent",
    "receivables",
    "fixed_income",
    "real_assets",
    "equities",
    "other",
]

ASSET_BUCKET_LABELS: dict[AssetBucketKey, str] = {
    "equities": "Equities",
    "fixed_income": "Fixed Income",
    "real_assets": "Real Assets",
    "cash_equivalent": "Cash",
    "receivables": "Receivables",
    "other": "Other",
}

CASH_EQUIVALENT_SYMBOLS: frozenset[str] = frozenset(
    {
        "CASH",
        "USD",
        "SPAXX",
        "VMFXX",
        "SWVXX",
        "FDRXX",
        "MMF",
        "FCASH",
        "CORE",
        "SWGXX",
        "SPRXX",
        "SGOV",
        "BIL",
        "USFR",
        "TFLO",
        "FZFXX",
        "TTTXX",
    }
)

FIXED_INCOME_SYMBOLS: frozenset[str] = frozenset(
    {
        "BND",
        "AGG",
        "TLT",
        "SHY",
        "IEF",
        "IEI",
        "LQD",
        "HYG",
        "TIP",
        "MUB",
        "VCIT",
        "VGIT",
        "VCSH",
        "VGSH",
        "SCHZ",
        "BNDX",
        "MBB",
        "JNK",
        "GOVT",
        "BSV",
        "BIV",
        "BLV",
        "VTEB",
        "SUB",
        "IGSB",
        "IGIB",
        "JPST",
        "MINT",
    }
)

REAL_ASSET_SYMBOLS: frozenset[str] = frozenset(
    {
        "VNQ",
        "VNQI",
        "SCHH",
        "IYR",
        "XLRE",
        "RWR",
        "GLD",
        "IAU",
        "GLDM",
        "SLV",
        "DBC",
        "PDBC",
        "GSG",
        "USO",
        "UNG",
        "COMT",
    }
)

_CASH_TEXT_RE = re.compile(
    r"\b(?:cash|money\s+market|sweep|settlement\s+fund|brokerage\s+cash|cash\s+equivalent|u\.?s\.?\s+dollar)\b",
    re.IGNORECASE,
)
_RECEIVABLES_TEXT_RE = re.compile(
    r"\b(?:receivable|receivables|accrued|pending\s+dividend|unsettled)\b",
    re.IGNORECASE,
)
# Word-bounded match strictly against security name/type/class/sector (NEVER ticker symbol),
# so tickers like MCD (McDonald's Corp) are never misclassified as CDs / Fixed Income.
_CRYPTO_SYMBOLS: frozenset[str] = frozenset(
    {
        "BTC",
        "CUR:BTC",
        "CURBTC",
        "BTC-USD",
        "ETH",
        "CUR:ETH",
        "CURETH",
        "ETH-USD",
        "SOL",
        "CUR:SOL",
        "CURSOL",
        "SOL-USD",
        "XRP",
        "ADA",
        "DOGE",
        "AVAX",
        "MATIC",
        "LTC",
        "BCH",
        "USDT",
        "USDC",
        "WBTC",
        "IBIT",
        "FBTC",
        "GBTC",
        "ETHE",
        "BITO",
    }
)
_CRYPTO_TEXT_RE = re.compile(
    r"\b(?:crypto|cryptocurrency|bitcoin|ethereum|digital\s+asset|stablecoin)\b",
    re.IGNORECASE,
)
_FIXED_INCOME_TEXT_RE = re.compile(
    r"\b(?:fixed[\s_-]?income|bond|bonds|treasury|treasuries|t-bill|t-note|municipal|muni|"
    r"debenture|certificate\s+of\s+deposit|brokered\s+cd|time\s+deposit|corporate\s+note|"
    r"sovereign\s+debt|debt\s+fund|credit\s+fund)\b",
    re.IGNORECASE,
)
_REAL_ASSET_TEXT_RE = re.compile(
    r"\b(?:real[\s_-]?assets?|commodit(?:y|ies)|gold\s+trust|silver\s+trust|precious\s+metal|"
    r"physical\s+gold|physical\s+silver|reit\s+etf|real\s+estate\s+etf)\b",
    re.IGNORECASE,
)
_EQUITY_TEXT_RE = re.compile(
    r"\b(?:equit(?:y|ies)|stock|stocks|common|etf|exchange[\s-]traded|index\s+fund|adr|"
    r"depositary|preferred|mutual\s+fund|shares|corp(?:oration)?|inc\.?|ltd\.?|plc|holdings)\b",
    re.IGNORECASE,
)
_PUBLIC_TICKER_RE = re.compile(r"^[A-Z]{1,5}(?:[.-][AB])?(?:\.(?:NS|BO))?$")


def classify_holding_asset_bucket(
    *,
    symbol: str | None = None,
    name: str | None = None,
    asset_type: str | None = None,
    asset_class: str | None = None,
    sector: str | None = None,
    is_cash_equivalent: bool | None = None,
) -> AssetBucketKey:
    """Classify a single holding into its canonical asset bucket."""
    sym = str(symbol or "").strip().upper()
    # IMPORTANT: Never include `sym` in the descriptive probe text, preventing
    # short ticker collisions (e.g., MCD matching "cd").
    descriptor = " ".join(
        part.strip()
        for part in (
            str(asset_type or ""),
            str(asset_class or ""),
            str(sector or ""),
            str(name or ""),
        )
        if part and part.strip()
    )

    if (
        is_cash_equivalent is True
        or sym in CASH_EQUIVALENT_SYMBOLS
        or _CASH_TEXT_RE.search(descriptor)
    ):
        return "cash_equivalent"

    if _RECEIVABLES_TEXT_RE.search(descriptor):
        return "receivables"

    bare_sym = sym[4:] if sym.startswith("CUR:") else sym
    if sym in _CRYPTO_SYMBOLS or bare_sym in _CRYPTO_SYMBOLS or _CRYPTO_TEXT_RE.search(descriptor):
        return "other"

    if sym in FIXED_INCOME_SYMBOLS or _FIXED_INCOME_TEXT_RE.search(descriptor):
        return "fixed_income"

    if sym in REAL_ASSET_SYMBOLS or _REAL_ASSET_TEXT_RE.search(descriptor):
        return "real_assets"

    if _EQUITY_TEXT_RE.search(descriptor) or _PUBLIC_TICKER_RE.match(sym):
        return "equities"

    return "other"


def classify_holding_asset_label(
    *,
    symbol: str | None = None,
    name: str | None = None,
    asset_type: str | None = None,
    asset_class: str | None = None,
    sector: str | None = None,
    is_cash_equivalent: bool | None = None,
) -> str:
    bucket = classify_holding_asset_bucket(
        symbol=symbol,
        name=name,
        asset_type=asset_type,
        asset_class=asset_class,
        sector=sector,
        is_cash_equivalent=is_cash_equivalent,
    )
    return ASSET_BUCKET_LABELS[bucket]
