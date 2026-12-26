"""Deterministic company-name, Indian NSE/BSE, index, crypto, and typo ticker resolver.

Resolves natural company names ("Tata Motors", "Reliance", "Nvidia", "HDFC Bank")
and common non-technical spelling typos ("invidia", "nvdia", "aple", "relaince",
"microsft", "infosis") to canonical market ticker symbols without extra LLM calls
or keyword intent routing. Explicit valid ticker symbols pass through untouched.
"""

from __future__ import annotations

import difflib
import re
from typing import Any

# Letters, digits and the separators real tickers use: BRK-B, 2222.SR, ^GSPC.
TICKER_PATTERN = re.compile(r"^[A-Z0-9^][A-Z0-9.\-^=]{0,15}$")

# Canonical company name, colloquial alias, and common misspelling map.
# Keys are normalized: lowercase, punctuation collapsed to single spaces.
_CANONICAL_ALIASES: dict[str, str] = {
    # US Mega-Cap & Popular Equities
    "apple": "AAPL",
    "aple": "AAPL",
    "appel": "AAPL",
    "aapl": "AAPL",
    "nvidia": "NVDA",
    "invidia": "NVDA",
    "nvdia": "NVDA",
    "nvidea": "NVDA",
    "nvidya": "NVDA",
    "nvda": "NVDA",
    "microsoft": "MSFT",
    "microsft": "MSFT",
    "micosoft": "MSFT",
    "msft": "MSFT",
    "alphabet": "GOOGL",
    "google": "GOOGL",
    "gogle": "GOOGL",
    "googel": "GOOGL",
    "googl": "GOOGL",
    "goog": "GOOG",
    "amazon": "AMZN",
    "amazn": "AMZN",
    "amzon": "AMZN",
    "amzn": "AMZN",
    "meta": "META",
    "meta platforms": "META",
    "facebook": "META",
    "tesla": "TSLA",
    "teslla": "TSLA",
    "telsa": "TSLA",
    "tsla": "TSLA",
    "berkshire": "BRK-B",
    "berkshire hathaway": "BRK-B",
    "brk b": "BRK-B",
    "brk.b": "BRK-B",
    "broadcom": "AVGO",
    "avgo": "AVGO",
    "amd": "AMD",
    "advanced micro devices": "AMD",
    "intel": "INTC",
    "netflix": "NFLX",
    "netflx": "NFLX",
    "palantir": "PLTR",
    "plantir": "PLTR",
    "coinbase": "COIN",
    "uber": "UBER",
    "spotify": "SPOT",
    "shopify": "SHOP",
    "snowflake": "SNOW",
    "costco": "COST",
    "walmart": "WMT",
    "disney": "DIS",
    "walt disney": "DIS",
    "nike": "NKE",
    "visa": "V",
    "mastercard": "MA",
    "eli lilly": "LLY",
    "lilly": "LLY",
    "novo nordisk": "NVO",
    "tsmc": "TSM",
    "taiwan semiconductor": "TSM",
    "asml": "ASML",
    "arm": "ARM",
    "oracle": "ORCL",
    "salesforce": "CRM",
    "adobe": "ADBE",
    "paypal": "PYPL",
    "starbucks": "SBUX",
    "boeing": "BA",
    "exxon": "XOM",
    "exxonmobil": "XOM",
    "chevron": "CVX",
    "jpmorgan": "JPM",
    "jp morgan": "JPM",
    "jpmorgan chase": "JPM",
    "goldman sachs": "GS",
    "morgan stanley": "MS",
    "bank of america": "BAC",
    "berkshire a": "BRK-A",
    "coca cola": "KO",
    "pepsi": "PEP",
    "pepsico": "PEP",
    "mcdonalds": "MCD",
    "procter and gamble": "PG",
    "johnson and johnson": "JNJ",
    "unitedhealth": "UNH",
    "qualcomm": "QCOM",
    "micron": "MU",
    "crowdstrike": "CRWD",
    "palo alto": "PANW",
    "servicenow": "NOW",
    "datadog": "DDOG",
    "cloudflare": "NET",
    "airbnb": "ABNB",
    "robinhood": "HOOD",
    "reddit": "RDDT",
    "super micro": "SMCI",
    "supermicro": "SMCI",
    # Indian NSE Large-Cap & Popular Equities (.NS)
    "reliance": "RELIANCE.NS",
    "relaince": "RELIANCE.NS",
    "reliance industries": "RELIANCE.NS",
    "ril": "RELIANCE.NS",
    "tcs": "TCS.NS",
    "tata consultancy": "TCS.NS",
    "tata consultancy services": "TCS.NS",
    "infosys": "INFY.NS",
    "infosis": "INFY.NS",
    "infy": "INFY.NS",
    "hdfc": "HDFCBANK.NS",
    "hdfc bank": "HDFCBANK.NS",
    "hdfcbank": "HDFCBANK.NS",
    "icici": "ICICIBANK.NS",
    "icici bank": "ICICIBANK.NS",
    "icicibank": "ICICIBANK.NS",
    "sbi": "SBIN.NS",
    "state bank": "SBIN.NS",
    "state bank of india": "SBIN.NS",
    "sbin": "SBIN.NS",
    "bharti airtel": "BHARTIARTL.NS",
    "airtel": "BHARTIARTL.NS",
    "bhartiartl": "BHARTIARTL.NS",
    "itc": "ITC.NS",
    "larsen": "LT.NS",
    "larsen and toubro": "LT.NS",
    "l&t": "LT.NS",
    "kotak": "KOTAKBANK.NS",
    "kotak bank": "KOTAKBANK.NS",
    "kotak mahindra": "KOTAKBANK.NS",
    "kotakbank": "KOTAKBANK.NS",
    "axis bank": "AXISBANK.NS",
    "axisbank": "AXISBANK.NS",
    "bajaj finance": "BAJFINANCE.NS",
    "bajfinance": "BAJFINANCE.NS",
    "hindustan unilever": "HINDUNILVR.NS",
    "hul": "HINDUNILVR.NS",
    "hindunilvr": "HINDUNILVR.NS",
    "maruti": "MARUTI.NS",
    "maruti suzuki": "MARUTI.NS",
    "tata motors": "TATAMOTORS.NS",
    "tatamotors": "TATAMOTORS.NS",
    "tata steel": "TATASTEEL.NS",
    "tatasteel": "TATASTEEL.NS",
    "tata power": "TATAPOWER.NS",
    "tatapower": "TATAPOWER.NS",
    "mahindra": "M&M.NS",
    "mahindra and mahindra": "M&M.NS",
    "sun pharma": "SUNPHARMA.NS",
    "sunpharma": "SUNPHARMA.NS",
    "wipro": "WIPRO.NS",
    "hcl tech": "HCLTECH.NS",
    "hcltech": "HCLTECH.NS",
    "tech mahindra": "TECHM.NS",
    "techm": "TECHM.NS",
    "adani enterprises": "ADANIENT.NS",
    "adanient": "ADANIENT.NS",
    "adani ports": "ADANIPORTS.NS",
    "adaniports": "ADANIPORTS.NS",
    "zomato": "ETERNAL.NS",
    "eternal": "ETERNAL.NS",
    "swiggy": "SWIGGY.NS",
    "paytm": "PAYTM.NS",
    "nykaa": "NYKAA.NS",
    "titan": "TITAN.NS",
    "asian paints": "ASIANPAINT.NS",
    "asianpaint": "ASIANPAINT.NS",
    "ultratech": "ULTRACEMCO.NS",
    "ultratech cement": "ULTRACEMCO.NS",
    "nestle india": "NESTLEIND.NS",
    "ntpc": "NTPC.NS",
    "ongc": "ONGC.NS",
    "power grid": "POWERGRID.NS",
    "powergrid": "POWERGRID.NS",
    "coal india": "COALINDIA.NS",
    "coalindia": "COALINDIA.NS",
    "jio financial": "JIOFIN.NS",
    "jiofin": "JIOFIN.NS",
    "trent": "TRENT.NS",
    "bajaj auto": "BAJAJ-AUTO.NS",
    "eicher motors": "EICHERMOT.NS",
    "dr reddy": "DRREDDY.NS",
    "dr reddys": "DRREDDY.NS",
    "cipla": "CIPLA.NS",
    "indigo": "INDIGO.NS",
    "interglobe aviation": "INDIGO.NS",
    "dmart": "DMART.NS",
    "avenue supermarts": "DMART.NS",
    "hal": "HAL.NS",
    "hindustan aeronautics": "HAL.NS",
    "bel": "BEL.NS",
    "bharat electronics": "BEL.NS",
    "irctc": "IRCTC.NS",
    # Indices, Broad ETFs & Major Crypto
    "nifty": "^NSEI",
    "nifty 50": "^NSEI",
    "nifty50": "^NSEI",
    "sensex": "^BSESN",
    "bse sensex": "^BSESN",
    "bank nifty": "^NSEBANK",
    "banknifty": "^NSEBANK",
    "sp500": "^GSPC",
    "s&p 500": "^GSPC",
    "s&p": "^GSPC",
    "nasdaq": "^IXIC",
    "dow jones": "^DJI",
    "dow": "^DJI",
    "bitcoin": "BTC-USD",
    "btc": "BTC-USD",
    "ethereum": "ETH-USD",
    "eth": "ETH-USD",
    "solana": "SOL-USD",
    "sol": "SOL-USD",
}

# Only fuzzy-match against multi-character company names (length >= 5) so short
# arbitrary 1-4 letter tickers like "TEST", "XYZ", "ABC" are never mis-rewritten.
_FUZZY_COMPANY_KEYS: tuple[str, ...] = tuple(key for key in _CANONICAL_ALIASES if len(key) >= 5)

_CLEAN_NAME_RE = re.compile(r"[^a-z0-9&.\-\s]+")
_EXPLICIT_SUFFIX_RE = re.compile(r"^[A-Z0-9^][A-Z0-9\-]*\.(NS|BO|L|TO|AX|HK|SR|PA|DE|SW)$")


def _normalize_alias_key(raw: str) -> str:
    cleaned = _CLEAN_NAME_RE.sub(" ", raw.strip().lower())
    return " ".join(cleaned.split())


def resolve_ticker_symbol(raw: Any) -> str | None:
    """Resolve a ticker symbol, company name, Indian NSE name, or typo to a valid ticker."""
    text = str(raw or "").strip()
    if not text:
        return None
    upper = text.upper()

    # 1. Explicit exchange-qualified tickers (e.g. RELIANCE.NS, 2222.SR, TCS.BO) pass through directly.
    if _EXPLICIT_SUFFIX_RE.fullmatch(upper):
        return upper

    # 2. Exact canonical alias / typo match (checked before raw regex so "NVDIA", "APLE",
    #    "RELIANCE", "TCS", "INFY", "HDFC", "BITCOIN" resolve accurately).
    alias_key = _normalize_alias_key(text)
    if alias_key in _CANONICAL_ALIASES:
        return _CANONICAL_ALIASES[alias_key]

    # 3. Bounded fuzzy match for longer misspelled company names (e.g. "relaince", "microsft",
    #    "tata motrs", "infosyss", "alphebet", "invidea") before falling back to raw symbol.
    if len(alias_key) >= 5 and not any(ch.isdigit() for ch in alias_key):
        close = difflib.get_close_matches(alias_key, _FUZZY_COMPANY_KEYS, n=1, cutoff=0.80)
        if close:
            return _CANONICAL_ALIASES[close[0]]

    # 4. Direct valid ticker pattern (e.g. NVDA, BRK-B, ^GSPC, TEST0, VOO).
    if TICKER_PATTERN.fullmatch(upper):
        return upper
    return None
