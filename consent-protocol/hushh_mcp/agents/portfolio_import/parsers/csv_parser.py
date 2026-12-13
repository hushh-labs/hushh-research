"""
CSV Parser for portfolio documents.

Supports:
- Schwab CSV exports
- Fidelity CSV exports
- Robinhood CSV exports
- Generic CSV formats
"""

import csv
import io
import logging
import re

from ..agent import EnhancedHolding, EnhancedPortfolio

logger = logging.getLogger(__name__)

# Sector mapping for common stocks
SECTOR_MAP = {
    "AAPL": "Technology",
    "MSFT": "Technology",
    "GOOGL": "Technology",
    "GOOG": "Technology",
    "AMZN": "Consumer Cyclical",
    "META": "Technology",
    "NVDA": "Technology",
    "TSLA": "Consumer Cyclical",
    "JPM": "Financial",
    "BAC": "Financial",
    "WFC": "Financial",
    "GS": "Financial",
    "JNJ": "Healthcare",
    "UNH": "Healthcare",
    "PFE": "Healthcare",
    "ABBV": "Healthcare",
    "XOM": "Energy",
    "CVX": "Energy",
    "COP": "Energy",
    "PG": "Consumer Defensive",
    "KO": "Consumer Defensive",
    "PEP": "Consumer Defensive",
    "DIS": "Communication Services",
    "NFLX": "Communication Services",
    "T": "Communication Services",
    "HD": "Consumer Cyclical",
    "NKE": "Consumer Cyclical",
    "MCD": "Consumer Cyclical",
    "V": "Financial",
    "MA": "Financial",
    "PYPL": "Financial",
    "SPY": "ETF",
    "QQQ": "ETF",
    "VTI": "ETF",
    "VOO": "ETF",
    "IWM": "ETF",
}


class CSVParser:
    """Parse CSV portfolio export files."""

    def parse(self, file_content: bytes) -> EnhancedPortfolio:
        """Parse CSV content into EnhancedPortfolio."""
        try:
            content = file_content.decode("utf-8-sig")
        except UnicodeDecodeError:
            content = file_content.decode("latin-1")

        lines = content.strip().split("\n")
        if not lines:
            return EnhancedPortfolio(source="csv")

        # Detect format from headers
        header = lines[0].lower()

        if "schwab" in header or "charles schwab" in content.lower():
            return self._parse_schwab_csv(content)
        elif "fidelity" in header or "fidelity" in content.lower():
            return self._parse_fidelity_csv(content)
        elif "robinhood" in header or "robinhood" in content.lower():
            return self._parse_robinhood_csv(content)
        else:
            return self._parse_generic_csv(content)

    def _parse_generic_csv(self, content: str) -> EnhancedPortfolio:
        """Parse generic CSV format with multi-brokerage header and cost-basis reconciliation."""
        holdings = []
        total_value = 0.0
        total_cost = 0.0
        total_gain_covered = 0.0
        total_cost_covered = 0.0

        # Skip leading metadata/banner rows before the actual CSV header row if present
        raw_lines = [line for line in content.splitlines() if line.strip()]
        header_idx = 0
        for idx, line in enumerate(raw_lines[:20]):
            lowered = line.lower()
            if any(
                token in lowered
                for token in ("symbol", "ticker", "instrument", "tradingsymbol", "security")
            ) and ("," in line or "\t" in line):
                header_idx = idx
                break
        normalized_content = "\n".join(raw_lines[header_idx:])
        reader = csv.DictReader(io.StringIO(normalized_content))

        for row in reader:
            # Normalize row keys safely (DictReader can emit None key for trailing commas)
            row = {
                str(k).lstrip("\ufeff").lower().strip(): (v or "")
                for k, v in row.items()
                if k is not None
            }

            # Try to extract symbol across US & global brokerages (Schwab, Fidelity, IBKR, Zerodha, Groww)
            symbol = None
            for key in [
                "symbol",
                "ticker",
                "stock",
                "security",
                "instrument",
                "tradingsymbol",
                "trading symbol",
            ]:
                if key in row and str(row[key]).strip():
                    symbol = str(row[key]).strip().upper()
                    break

            if not symbol or symbol in {"TOTAL", "ACCOUNT TOTAL", "GRAND TOTAL", "SUBTOTAL", ""}:
                continue

            # Extract name
            name = symbol
            for key in ["name", "description", "security name", "company", "instrument"]:
                if key in row and str(row[key]).strip():
                    name = str(row[key]).strip()
                    break

            # Extract numeric values
            quantity = self._parse_number(
                row.get("quantity")
                or row.get("shares")
                or row.get("qty")
                or row.get("qty.")
                or row.get("units", "0")
            )
            price = self._parse_number(
                row.get("price")
                or row.get("current price")
                or row.get("last price")
                or row.get("ltp")
                or row.get("close", "0")
            )
            value = self._parse_number(
                row.get("value")
                or row.get("market value")
                or row.get("current value")
                or row.get("cur. val", "0")
            )
            raw_cost_total = self._parse_number(
                row.get("cost basis")
                or row.get("cost basis total")
                or row.get("cost")
                or row.get("total cost")
                or row.get("invested", "0")
            )
            avg_cost = self._parse_number(
                row.get("avg. cost")
                or row.get("avg cost")
                or row.get("average cost")
                or row.get("cost per share", "0")
            )
            cost = (
                raw_cost_total
                if raw_cost_total > 0
                else (avg_cost * quantity if avg_cost > 0 and quantity > 0 else 0.0)
            )
            reported_pnl = self._parse_optional_number(
                row.get("p&l")
                or row.get("unrealized gain/loss")
                or row.get("total gain/loss dollar")
                or row.get("gain/loss")
            )

            # Reconcile derived fields honestly without fabricating cost basis
            if value == 0 and quantity > 0 and price > 0:
                value = quantity * price
            if price == 0 and quantity > 0 and value > 0:
                price = value / quantity

            is_cash = symbol in {"CASH", "USD", "INR", "SPAXX", "FDRXX", "VMFXX", "SWVXX"} or (
                "cash" in symbol.lower() and quantity == 0
            )
            if is_cash:
                if value <= 0:
                    continue
                holding = EnhancedHolding(
                    symbol=symbol,
                    name=name if name != symbol else "Cash & Equivalents",
                    quantity=quantity if quantity > 0 else value,
                    price_per_unit=1.0 if price <= 0 else price,
                    market_value=value,
                    cost_basis=value,
                    unrealized_gain_loss=0.0,
                    unrealized_gain_loss_pct=0.0,
                    sector="Cash",
                    asset_type="cash",
                )
                holdings.append(holding)
                total_value += value
                total_cost += value
                continue

            if value <= 0 and quantity <= 0:
                continue

            if cost > 0:
                gain_loss = reported_pnl if reported_pnl is not None else (value - cost)
                gain_loss_pct = gain_loss / cost * 100.0
                total_cost += cost
                total_cost_covered += cost
                total_gain_covered += gain_loss
            else:
                gain_loss = reported_pnl if reported_pnl is not None else 0.0
                gain_loss_pct = 0.0

            holding = EnhancedHolding(
                symbol=symbol,
                name=name,
                quantity=quantity,
                price_per_unit=price,
                market_value=value,
                cost_basis=cost,
                unrealized_gain_loss=gain_loss,
                unrealized_gain_loss_pct=gain_loss_pct,
                sector=SECTOR_MAP.get(symbol),
                asset_type=self._infer_asset_type(symbol, name),
            )

            holdings.append(holding)
            total_value += value

        total_gain_pct = (
            (total_gain_covered / total_cost_covered * 100.0) if total_cost_covered > 0 else 0.0
        )
        portfolio = EnhancedPortfolio(
            holdings=holdings,
            ending_value=total_value,
            total_cost_basis=total_cost,
            total_unrealized_gain_loss=total_gain_covered,
            total_unrealized_gain_loss_pct=total_gain_pct,
            source="csv",
        )

        logger.info("CSV Parser: %d holdings, %.2f total value", len(holdings), total_value)
        return portfolio

    def _parse_schwab_csv(self, content: str) -> EnhancedPortfolio:
        """Parse Schwab-specific CSV format."""
        lines = content.strip().split("\n")

        # Find the actual header row (contains 'Symbol')
        header_idx = 0
        for i, line in enumerate(lines):
            if "symbol" in line.lower():
                header_idx = i
                break

        clean_content = "\n".join(lines[header_idx:])
        portfolio = self._parse_generic_csv(clean_content)
        portfolio.source = "schwab"
        return portfolio

    def _parse_fidelity_csv(self, content: str) -> EnhancedPortfolio:
        """Parse Fidelity-specific CSV format."""
        portfolio = self._parse_generic_csv(content)
        portfolio.source = "fidelity"
        return portfolio

    def _parse_robinhood_csv(self, content: str) -> EnhancedPortfolio:
        """Parse Robinhood-specific CSV format."""
        portfolio = self._parse_generic_csv(content)
        portfolio.source = "robinhood"
        return portfolio

    def _parse_optional_number(self, value: str | None) -> float | None:
        """Parse an optional numeric string, returning None when blank or unparseable."""
        if value is None or not str(value).strip():
            return None
        clean = re.sub(r"[$₹€£,\s]", "", str(value))
        if clean.startswith("(") and clean.endswith(")"):
            clean = "-" + clean[1:-1]
        clean = clean.replace("%", "")
        if not clean or clean in {"-", "--", "N/A", "n/a"}:
            return None
        try:
            return float(clean)
        except ValueError:
            return None

    def _parse_number(self, value: str) -> float:
        """Parse a number from string, handling currency symbols and commas."""
        parsed = self._parse_optional_number(value)
        return parsed if parsed is not None else 0.0

    def _infer_asset_type(self, symbol: str, name: str) -> str:
        """Infer asset type from symbol and name."""
        name_lower = name.lower()

        if symbol in ["SPY", "QQQ", "VTI", "VOO", "IWM", "VEA", "VWO", "EFA", "IEMG", "JNK", "HYG"]:
            return "etf"
        elif "etf" in name_lower or "fund" in name_lower:
            return "etf"
        elif "bond" in name_lower or "treasury" in name_lower or "note" in name_lower:
            return "bond"
        elif "preferred" in name_lower:
            return "preferred"
        elif symbol == "CASH" or "money market" in name_lower:
            return "cash"
        else:
            return "stock"
