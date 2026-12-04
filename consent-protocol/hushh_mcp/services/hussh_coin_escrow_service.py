# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Canonical hussh Coin hybrid wallet escrow for open-ended user-to-user requests.

Brand contract: the canonical user-facing currency name is ``hussh Coin``
(1 hussh Coin = 1 USD cent). Legacy ``hashcoin_wallets`` and immutable
``hashcoin_ledger_entries`` tables remain intact for zero-downtime compatibility.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from sqlalchemy import text

from hushh_mcp.services.hashcoin_wallet_service import HashcoinWalletService

HUSSH_COIN_DISPLAY_NAME = "hussh Coin"
HUSSH_COIN_DISPLAY_PLURAL = "hussh Coins"
MIN_ESCROW_COINS = 100
MAX_ESCROW_COINS = 50_000


class HusshCoinEscrowError(RuntimeError):
    """Safe error code carrying no user PII or credentials."""


@dataclass(frozen=True, slots=True)
class HybridFundingQuote:
    amount_coins: int
    available_wallet_coins: int
    wallet_funded_coins: int
    stripe_shortfall_cents: int
    fully_covered_by_wallet: bool

    def as_dict(self) -> dict[str, Any]:
        return {
            "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
            "amountCoins": self.amount_coins,
            "amountUsd": f"{self.amount_coins / 100:.2f}",
            "availableWalletCoins": self.available_wallet_coins,
            "walletFundedCoins": self.wallet_funded_coins,
            "stripeShortfallCents": self.stripe_shortfall_cents,
            "stripeShortfallUsd": f"{self.stripe_shortfall_cents / 100:.2f}",
            "fullyCoveredByWallet": self.fully_covered_by_wallet,
            "requiresStripeCheckout": self.stripe_shortfall_cents > 0,
        }


def format_hussh_coins(coins: int) -> str:
    """Format an integer coin balance (1 coin = 1 USD cent) cleanly."""
    clean = int(coins)
    unit = HUSSH_COIN_DISPLAY_NAME if abs(clean) == 1 else HUSSH_COIN_DISPLAY_PLURAL
    usd = f"${abs(clean) / 100:,.2f}"
    sign = "-" if clean < 0 else ""
    return f"{sign}{abs(clean):,} {unit} ({sign}{usd})"


def quote_hybrid_funding(*, available_wallet_coins: int, amount_coins: int) -> HybridFundingQuote:
    """Split a request's coin price across available hussh Coin balance and Stripe."""
    if isinstance(amount_coins, bool) or not isinstance(amount_coins, int) or amount_coins < 0:
        raise HusshCoinEscrowError("invalid_amount")
    if amount_coins == 0:
        return HybridFundingQuote(
            amount_coins=0,
            available_wallet_coins=max(0, int(available_wallet_coins)),
            wallet_funded_coins=0,
            stripe_shortfall_cents=0,
            fully_covered_by_wallet=True,
        )
    if (
        amount_coins < MIN_ESCROW_COINS
        or amount_coins > MAX_ESCROW_COINS
        or amount_coins % 100 != 0
    ):
        raise HusshCoinEscrowError("invalid_amount")
    usable = max(0, int(available_wallet_coins))
    wallet_part = min(usable, amount_coins)
    shortfall = amount_coins - wallet_part
    return HybridFundingQuote(
        amount_coins=amount_coins,
        available_wallet_coins=usable,
        wallet_funded_coins=wallet_part,
        stripe_shortfall_cents=shortfall,
        fully_covered_by_wallet=shortfall == 0,
    )


def _deterministic_source_ref(kind: str, escrow_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"https://one.hussh.si/escrow/{kind}/{escrow_id}"))


def _wallet_available_coins(connection: Any, *, user_id: str, stripe_mode: str) -> tuple[str, int]:
    wallet_id = HashcoinWalletService.ensure_wallet(
        connection, user_id=user_id, stripe_mode=stripe_mode
    )
    balance_row = (
        connection.execute(
            text(
                """SELECT COALESCE(SUM(amount_coins), 0) AS total_coins
                   FROM hashcoin_ledger_entries
                   WHERE wallet_id = CAST(:wallet AS UUID)"""
            ),
            {"wallet": wallet_id},
        )
        .mappings()
        .first()
    )
    total = int(balance_row["total_coins"]) if balance_row else 0
    return wallet_id, max(0, total)


def quote_request_escrow(
    connection: Any,
    *,
    requester_user_id: str,
    amount_coins: int,
    stripe_mode: str = "test",
) -> HybridFundingQuote:
    mode = "live" if stripe_mode == "live" else "test"
    _, available = _wallet_available_coins(connection, user_id=requester_user_id, stripe_mode=mode)
    return quote_hybrid_funding(available_wallet_coins=available, amount_coins=amount_coins)


def hold_escrow(
    connection: Any,
    *,
    request_id: str,
    requester_user_id: str,
    owner_user_id: str,
    amount_coins: int,
    stripe_mode: str = "test",
    stripe_payment_intent_id: str | None = None,
    terms_digest: str | None = None,
    allow_stripe_shortfall: bool = False,
) -> dict[str, Any]:
    """Lock requester hussh Coins into atomic request escrow (idempotent on active hold)."""
    mode = "live" if stripe_mode == "live" else "test"
    if requester_user_id == owner_user_id:
        raise HusshCoinEscrowError("self_escrow_forbidden")
    existing = (
        connection.execute(
            text(
                """SELECT escrow_id, amount_coins, wallet_funded_coins, stripe_funded_coins,
                          status, terms_digest
                   FROM hussh_coin_escrows
                   WHERE request_id = CAST(:request AS UUID) AND status = 'held'
                   FOR UPDATE"""
            ),
            {"request": request_id},
        )
        .mappings()
        .first()
    )
    if existing is not None:
        return {
            "escrowId": str(existing["escrow_id"]),
            "status": existing["status"],
            "amountCoins": int(existing["amount_coins"]),
            "walletFundedCoins": int(existing["wallet_funded_coins"]),
            "stripeFundedCoins": int(existing["stripe_funded_coins"]),
            "termsDigest": existing["terms_digest"],
        }

    wallet_id, available = _wallet_available_coins(
        connection, user_id=requester_user_id, stripe_mode=mode
    )
    quote = quote_hybrid_funding(available_wallet_coins=available, amount_coins=amount_coins)
    if quote.stripe_shortfall_cents > 0 and not allow_stripe_shortfall:
        raise HusshCoinEscrowError("insufficient_wallet_balance")

    escrow_id = str(uuid4())
    connection.execute(
        text(
            """INSERT INTO hussh_coin_escrows
               (escrow_id, request_id, requester_user_id, owner_user_id, stripe_mode,
                amount_coins, wallet_funded_coins, stripe_funded_coins, status,
                stripe_payment_intent_id, terms_digest)
               VALUES (CAST(:escrow AS UUID), CAST(:request AS UUID), :requester, :owner,
                       :mode, :amount, :wallet_part, :stripe_part, 'held', :pi, :digest)"""
        ),
        {
            "escrow": escrow_id,
            "request": request_id,
            "requester": requester_user_id,
            "owner": owner_user_id,
            "mode": mode,
            "amount": quote.amount_coins,
            "wallet_part": quote.wallet_funded_coins,
            "stripe_part": quote.stripe_shortfall_cents,
            "pi": stripe_payment_intent_id,
            "digest": terms_digest,
        },
    )
    if quote.wallet_funded_coins > 0:
        HashcoinWalletService._post(
            connection,
            wallet_id=wallet_id,
            kind="escrow_hold",
            source=_deterministic_source_ref("hold", escrow_id),
            amount=-quote.wallet_funded_coins,
        )
    connection.execute(
        text(
            """UPDATE pkm_answer_requests
               SET escrow_id = CAST(:escrow AS UUID), updated_at = clock_timestamp()
               WHERE request_id = CAST(:request AS UUID)"""
        ),
        {"escrow": escrow_id, "request": request_id},
    )
    return {
        "escrowId": escrow_id,
        "status": "held",
        "amountCoins": quote.amount_coins,
        "walletFundedCoins": quote.wallet_funded_coins,
        "stripeFundedCoins": quote.stripe_shortfall_cents,
        "termsDigest": terms_digest,
    }


def release_escrow(connection: Any, *, request_id: str) -> dict[str, Any] | None:
    """Credit the recipient's hussh Coin wallet when encrypted delivery unlocks."""
    row = (
        connection.execute(
            text(
                """SELECT escrow_id, owner_user_id, stripe_mode, amount_coins, status
                   FROM hussh_coin_escrows
                   WHERE request_id = CAST(:request AS UUID) AND status = 'held'
                   FOR UPDATE"""
            ),
            {"request": request_id},
        )
        .mappings()
        .first()
    )
    if row is None:
        return None
    escrow_id = str(row["escrow_id"])
    owner_wallet = HashcoinWalletService.ensure_wallet(
        connection, user_id=row["owner_user_id"], stripe_mode=row["stripe_mode"]
    )
    HashcoinWalletService._post(
        connection,
        wallet_id=owner_wallet,
        kind="escrow_release",
        source=_deterministic_source_ref("release", escrow_id),
        amount=int(row["amount_coins"]),
    )
    connection.execute(
        text(
            """UPDATE hussh_coin_escrows
               SET status = 'released', settled_at = clock_timestamp(),
                   updated_at = clock_timestamp()
               WHERE escrow_id = CAST(:escrow AS UUID)"""
        ),
        {"escrow": escrow_id},
    )
    return {
        "escrowId": escrow_id,
        "status": "released",
        "amountCoins": int(row["amount_coins"]),
    }


def refund_escrow(connection: Any, *, request_id: str) -> dict[str, Any] | None:
    """Return any wallet-funded hussh Coins to the requester on decline/cancel/not_found."""
    row = (
        connection.execute(
            text(
                """SELECT escrow_id, requester_user_id, stripe_mode,
                          wallet_funded_coins, stripe_funded_coins, status
                   FROM hussh_coin_escrows
                   WHERE request_id = CAST(:request AS UUID) AND status = 'held'
                   FOR UPDATE"""
            ),
            {"request": request_id},
        )
        .mappings()
        .first()
    )
    if row is None:
        return None
    escrow_id = str(row["escrow_id"])
    wallet_part = int(row["wallet_funded_coins"])
    if wallet_part > 0:
        req_wallet = HashcoinWalletService.ensure_wallet(
            connection, user_id=row["requester_user_id"], stripe_mode=row["stripe_mode"]
        )
        HashcoinWalletService._post(
            connection,
            wallet_id=req_wallet,
            kind="escrow_refund",
            source=_deterministic_source_ref("refund", escrow_id),
            amount=wallet_part,
        )
    connection.execute(
        text(
            """UPDATE hussh_coin_escrows
               SET status = 'refunded', settled_at = clock_timestamp(),
                   updated_at = clock_timestamp()
               WHERE escrow_id = CAST(:escrow AS UUID)"""
        ),
        {"escrow": escrow_id},
    )
    return {
        "escrowId": escrow_id,
        "status": "refunded",
        "refundedWalletCoins": wallet_part,
        "stripeRefundPendingCents": int(row["stripe_funded_coins"]),
    }


def is_valid_uuid(value: str | None) -> bool:
    try:
        UUID(str(value or ""))
        return True
    except (TypeError, ValueError):
        return False
