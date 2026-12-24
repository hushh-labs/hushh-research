"""Authenticated funding, verified funding receipts and original-source refunds."""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import urlencode
from uuid import UUID

from .domain import MICRO_PER_CENT as _MICRO_PER_CENT
from .domain import CommerceError
from .provider_contracts import ProviderContext, _derived_id, _hosted_url, _opaque, _operation_id
from .provider_return_surfaces import resolve_return_surface
from .provider_sandbox import reserve_reviewer_funding
from .stripe_adapter import CommerceProviderError


class FundingCheckout(ProviderContext):
    async def _existing_customer_id(self, user_id: str) -> str | None:
        async def read(connection: Any) -> dict[str, Any] | None:
            row = await connection.fetchrow(
                "SELECT * FROM scope_commerce_stripe_customers WHERE user_id=$1", user_id
            )
            return dict(row) if row is not None else None

        saved = await self.store._transaction(read)
        if saved is None:
            return None
        if saved["livemode"] is not self.config.livemode:
            raise CommerceProviderError("provider_account_mismatch")
        return str(saved["customer_id"])

    async def _customer(self, user_id: str) -> str:
        existing = await self._existing_customer_id(user_id)
        if existing is not None:
            return existing
        operation_id = _derived_id(user_id, "customer")
        metadata = self._metadata(operation_id, user_id)
        response = await self._run_operation(
            user_id=user_id,
            operation_id=operation_id,
            kind="customer",
            request={"metadata": metadata},
            validate=lambda value: self._validate_object(
                value, object_type="customer", metadata=metadata
            ),
        )

        async def bind(connection: Any) -> None:
            await connection.execute(
                """INSERT INTO scope_commerce_stripe_customers(user_id,customer_id,livemode)
                VALUES($1,$2,$3) ON CONFLICT(user_id) DO NOTHING""",
                user_id,
                response["id"],
                self.config.livemode,
            )
            row = await connection.fetchrow(
                "SELECT customer_id,livemode FROM scope_commerce_stripe_customers WHERE user_id=$1",
                user_id,
            )
            if row["customer_id"] != response["id"] or row["livemode"] is not self.config.livemode:
                raise CommerceProviderError("provider_account_mismatch")

        await self.store._transaction(bind)
        return response["id"]

    async def bank_checkout(self, *, payer_user_id: str, quote_id: str) -> dict[str, Any]:
        from hushh_mcp.services.scope_commerce_requests import resolve_commerce_request

        if self.config.livemode or self.config.sandbox_policy is None:
            raise CommerceProviderError("provider_sandbox_only")
        if not re.fullmatch(r"pmc_[A-Za-z0-9]+", self.config.bank_checkout_configuration_id):
            raise CommerceProviderError("provider_configuration_invalid")
        self._admit_actor(payer_user_id)
        await self._admit()
        operation_id = _derived_id(quote_id, "bank_checkout")

        async def reserve(connection: Any) -> dict[str, Any]:
            purchase = await connection.fetchrow(
                """SELECT p.*, q.expires_at > clock_timestamp() AS quote_valid,
                          p.fulfillment_deadline > clock_timestamp() AS request_valid
                   FROM scope_commerce_purchases p JOIN scope_commerce_quotes q USING (quote_id)
                   WHERE p.quote_id=$1 AND p.payer_user_id=$2 FOR UPDATE OF p""",
                UUID(quote_id),
                payer_user_id,
            )
            if (
                not purchase
                or purchase["status"] != "awaiting_payment"
                or not purchase["quote_valid"]
                or not purchase["request_valid"]
                or purchase["buyer_app_id"] != "agent_one"
                or not 50 <= purchase["price_cents"] <= 100_000
            ):
                raise CommerceError("purchase_unavailable")
            binding = await resolve_commerce_request(
                str(purchase["request_id"]),
                payer_user_id,
                require_payer=True,
                connection=connection,
            )
            if binding["metadata"].get("request_source") not in {
                "marketplace",
                "one_person_profile",
            }:
                raise CommerceError("purchase_unavailable")
            self.store._admit_actors(purchase["owner_user_id"], payer_user_id)
            await self.store._registered_key(connection, purchase)
            if not await connection.fetchval(
                "SELECT eligible FROM scope_commerce_seller_accounts WHERE user_id=$1 FOR SHARE",
                purchase["owner_user_id"],
            ):
                raise CommerceError("seller_onboarding_required")
            reservation = await reserve_reviewer_funding(
                self.store,
                self.config.sandbox_policy,
                payer_user_id=payer_user_id,
                buyer_app_id=purchase["buyer_app_id"],
                funding_id=operation_id,
                amount_cents=purchase["price_cents"],
                conn=connection,
            )
            if reservation["status"] != "reserved":
                raise CommerceError("purchase_unavailable")
            return dict(purchase)

        purchase = await self.store._transaction(reserve)
        return await self.funding_checkout(
            payer_user_id=payer_user_id,
            buyer_app_id=purchase["buyer_app_id"],
            amount_cents=purchase["price_cents"],
            operation_id=operation_id,
            return_surface="website",
            bank_quote_id=quote_id,
        )

    async def funding_checkout(
        self,
        *,
        payer_user_id: str,
        buyer_app_id: str | None,
        amount_cents: int,
        operation_id: str,
        return_surface: str = "one",
        bank_quote_id: str | None = None,
    ) -> dict[str, Any]:
        if type(amount_cents) is not int or not 50 <= amount_cents <= 100_000:
            raise CommerceProviderError("funding_amount_invalid")
        operation_id = _operation_id(operation_id)
        try:
            return_origin, return_route = resolve_return_surface(self.config, return_surface)
        except ValueError:
            raise CommerceProviderError("provider_configuration_invalid") from None
        self._admit_actor(payer_user_id)
        await self._admit()
        parameters = dict(
            payer_user_id=payer_user_id,
            buyer_app_id=buyer_app_id,
            funding_id=operation_id,
            amount_cents=amount_cents,
        )
        if bank_quote_id is None:
            if self.config.sandbox_policy is not None:
                await reserve_reviewer_funding(self.store, self.config.sandbox_policy, **parameters)
            else:
                await self.store.reserve_funding(**parameters)
        customer = await self._customer(payer_user_id)
        metadata = self._metadata(operation_id, payer_user_id)
        metadata["buyer_app_ref"] = _opaque(buyer_app_id or "person")
        if bank_quote_id is not None:
            metadata["bank_quote_id"] = bank_quote_id
        return_path = (
            return_origin
            + return_route
            + "?"
            + urlencode({"commerceAttemptId": operation_id, "commerceReturn": "1"})
        )
        request = {
            "mode": "payment",
            "customer": customer,
            "client_reference_id": operation_id,
            "metadata": metadata,
            "payment_intent_data": {"metadata": metadata},
            "allowed_payment_method_types": ["card", "link"],
            "line_items": [
                {
                    "price_data": {
                        "currency": "usd",
                        "unit_amount": amount_cents,
                        "product_data": {"name": "Information access balance"},
                    },
                    "quantity": 1,
                }
            ],
            "success_url": return_path,
            "cancel_url": return_path,
        }

        if bank_quote_id is not None:
            del request["allowed_payment_method_types"]
            request["payment_method_configuration"] = self.config.bank_checkout_configuration_id
            request["line_items"][0]["price_data"]["product_data"]["name"] = "Information access"

        def validate(session: dict[str, Any]) -> None:
            self._validate_object(session, object_type="checkout.session", metadata=metadata)
            if (
                session.get("mode") != "payment"
                or session.get("customer") != customer
                or session.get("client_reference_id") != operation_id
                or session.get("amount_total") != amount_cents
                or session.get("currency") != "usd"
                or session.get("livemode") is not self.config.livemode
                or (
                    bank_quote_id is not None
                    and session.get("payment_method_types") != ["us_bank_account"]
                )
                or not _hosted_url(session.get("url"), {"checkout.stripe.com"})
            ):
                raise CommerceProviderError("provider_response_mismatch")

        session = await self._run_operation(
            user_id=payer_user_id,
            operation_id=operation_id,
            kind="funding",
            request=request,
            validate=validate,
        )
        return {
            "fundingId": operation_id,
            "checkoutUrl": session["url"],
            "returnUrl": return_path,
            "status": "checkout_open",
        }

    async def list_payment_methods(self, *, user_id: str) -> dict[str, Any]:
        """Return non-secret saved Stripe paying method summaries for the owner."""
        customer_id = await self._existing_customer_id(user_id)
        if not customer_id:
            return {
                "connected": False,
                "brand": None,
                "last4": None,
                "exp_month": None,
                "exp_year": None,
                "payment_method_id": None,
                "payment_methods": [],
            }
        raw_methods = await self.adapter.list_payment_methods(customer_id)
        methods: list[dict[str, Any]] = []
        for item in raw_methods:
            pm_id = str(item.get("payment_method_id") or "").strip()
            if not pm_id:
                continue
            methods.append(
                {
                    "connected": True,
                    "brand": item.get("brand"),
                    "last4": item.get("last4"),
                    "exp_month": item.get("exp_month"),
                    "exp_year": item.get("exp_year"),
                    "payment_method_id": pm_id,
                }
            )
        if not methods:
            return {
                "connected": False,
                "brand": None,
                "last4": None,
                "exp_month": None,
                "exp_year": None,
                "payment_method_id": None,
                "payment_methods": [],
            }
        primary = methods[0]
        return {
            "connected": True,
            "brand": primary["brand"],
            "last4": primary["last4"],
            "exp_month": primary["exp_month"],
            "exp_year": primary["exp_year"],
            "payment_method_id": primary["payment_method_id"],
            "payment_methods": methods,
        }

    async def payment_method_setup_checkout(
        self,
        *,
        payer_user_id: str,
        operation_id: str,
        return_surface: str = "one",
    ) -> dict[str, Any]:
        """Create a Stripe Checkout Setup session (mode='setup', zero charge) for paying setup."""
        operation_id = _operation_id(operation_id)
        try:
            return_origin, return_route = resolve_return_surface(self.config, return_surface)
        except ValueError:
            raise CommerceProviderError("provider_configuration_invalid") from None
        self._admit_actor(payer_user_id)
        await self._admit()
        customer = await self._customer(payer_user_id)
        metadata = self._metadata(operation_id, payer_user_id)
        metadata["payment_kind"] = "payment_method_setup"
        return_path = (
            return_origin
            + return_route
            + "?"
            + urlencode({"paymentMethodSetup": "1", "setupAttemptId": operation_id})
        )
        request = {
            "mode": "setup",
            "currency": "usd",
            "customer": customer,
            "client_reference_id": operation_id,
            "metadata": metadata,
            "payment_method_types": ["card", "link"],
            "success_url": return_path,
            "cancel_url": return_path,
        }

        def validate(session: dict[str, Any]) -> None:
            self._validate_object(session, object_type="checkout.session", metadata=metadata)
            if (
                session.get("mode") != "setup"
                or session.get("customer") != customer
                or session.get("client_reference_id") != operation_id
                or session.get("livemode") is not self.config.livemode
                or not _hosted_url(session.get("url"), {"checkout.stripe.com"})
            ):
                raise CommerceProviderError("provider_response_mismatch")

        session = await self._run_operation(
            user_id=payer_user_id,
            operation_id=operation_id,
            kind="payment_method_setup",
            request=request,
            validate=validate,
        )
        return {
            "setupId": operation_id,
            "checkoutUrl": session["url"],
            "returnUrl": return_path,
            "status": "setup_open",
            "charged": False,
        }


class FundingReceipt(ProviderContext):
    async def _bound_funding_session(self, session: dict[str, Any]) -> dict[str, Any]:
        metadata = session.get("metadata") or {}
        operation_id = _operation_id(metadata.get("scope_operation_id"))

        async def read(connection: Any) -> dict[str, Any] | None:
            row = await connection.fetchrow(
                "SELECT * FROM scope_commerce_provider_operations WHERE operation_id=$1::uuid",
                operation_id,
            )
            return dict(row) if row else None

        operation = await self.store._transaction(read)
        if operation is None or operation["kind"] != "funding":
            raise CommerceProviderError("provider_invalid_event")
        request = operation["request_json"]
        request = json.loads(request) if isinstance(request, str) else request
        amount = request["line_items"][0]["price_data"]["unit_amount"]
        if (
            session.get("object") != "checkout.session"
            or session.get("id") != operation["provider_id"]
            or session.get("mode") != "payment"
            or session.get("amount_total") != amount
            or type(session.get("amount_total")) is not int
            or session.get("currency") != "usd"
            or session.get("customer") != request["customer"]
            or session.get("client_reference_id") != operation_id
            or session.get("livemode") is not self.config.livemode
            or metadata != request["metadata"]
        ):
            raise CommerceProviderError("provider_invalid_event")
        return operation

    async def _cancel_failed_funding_session(self, session: dict[str, Any]) -> bool:
        operation = await self._bound_funding_session(session)
        if session.get("status") != "complete" or session.get("payment_status") != "unpaid":
            return False
        intent_id = session.get("payment_intent")
        if not isinstance(intent_id, str):
            return False
        intent = await self.adapter.retrieve("payment_intent", intent_id)
        if (
            intent.get("object") != "payment_intent"
            or intent.get("id") != intent_id
            or intent.get("amount") != session["amount_total"]
            or type(intent.get("amount")) is not int
            or intent.get("currency") != "usd"
            or intent.get("customer") != session["customer"]
            or intent.get("metadata") != session["metadata"]
            or intent.get("livemode") is not self.config.livemode
        ):
            raise CommerceProviderError("provider_invalid_event")
        if type(intent.get("amount_received")) is not int or intent["amount_received"] != 0:
            return False
        failed = intent.get("status") == "canceled" or (
            intent.get("status") == "requires_payment_method"
            and bool(intent.get("last_payment_error"))
        )
        if not failed:
            return False
        # The checkout is closed and the exact intent has received no funds.
        # A later success is handled by the existing frozen-funding recovery.
        await self.store.cancel_funding(funding_id=str(operation["operation_id"]))
        return True

    async def _settle_funding_session(self, session: dict[str, Any], *, event_id: str) -> None:
        operation = await self._bound_funding_session(session)
        if (
            session.get("payment_status") != "paid"
            or session.get("status") != "complete"
            or not isinstance(session.get("payment_intent"), str)
        ):
            raise CommerceProviderError("provider_invalid_event")
        metadata, amount = session["metadata"], session["amount_total"]
        operation_id = str(operation["operation_id"])
        bank_quote_id = metadata.get("bank_quote_id")
        if bank_quote_id and _derived_id(bank_quote_id, "bank_checkout") != operation_id:
            raise CommerceProviderError("provider_invalid_event")
        receipt = await self.adapter.funding_receipt(
            session["payment_intent"],
            expected={
                "metadata": metadata,
                "amount_cents": amount,
                "customer_id": session["customer"],
                "livemode": self.config.livemode,
                **({"payment_method_type": "us_bank_account"} if bank_quote_id else {}),
            },
        )

        # App ownership was checked when reserving the persisted funding row.
        # Never reconstruct authority from provider-supplied metadata.
        async def settle(connection: Any) -> None:
            funding = await connection.fetchrow(
                """SELECT w.buyer_app_id, w.erased_at, f.status FROM scope_commerce_fundings f
                JOIN scope_commerce_wallets w ON w.wallet_id=f.wallet_id
                WHERE f.funding_id=$1::uuid""",
                operation_id,
            )
            if funding is None:
                raise CommerceError("funding_binding_mismatch")
            receipt_fields = dict(
                payer_user_id=operation["user_id"],
                buyer_app_id=funding["buyer_app_id"],
                funding_id=operation_id,
                payment_intent_id=receipt.payment_intent_id,
                charge_id=receipt.charge_id,
                provider_event_id=event_id,
                amount_cents=receipt.amount_cents,
                fee_micro_usd=receipt.fee_micro_usd,
                balance_transaction_id=receipt.balance_transaction_id,
                livemode=receipt.livemode,
                conn=connection,
            )
            if not bank_quote_id or funding["erased_at"] or funding["status"] != "reserved":
                await self.store.settle_funding(**receipt_fields)
                from hushh_mcp.services.information_exchange.envelope_escrow import (
                    EnvelopeEscrowService,
                )

                await EnvelopeEscrowService().release_on_payment_settled(
                    funding_id=operation_id,
                    purchase_id=bank_quote_id,
                    provider_event_id=event_id,
                    conn=connection,
                )
                return

            from hushh_mcp.consent.paid_admission import record_paid_funded
            from hushh_mcp.services.information_exchange.envelope_escrow import (
                EnvelopeEscrowService,
            )
            from hushh_mcp.services.scope_commerce_requests import CommerceRequestError

            try:
                async with connection.transaction():
                    await self.store.settle_funding(**receipt_fields)
                    await self.store.reserve_purchase(
                        payer_user_id=operation["user_id"],
                        quote_id=bank_quote_id,
                        idempotency_key=operation_id,
                        on_reserved=record_paid_funded,
                        bank_funding_id=operation_id,
                        conn=connection,
                    )
                    await EnvelopeEscrowService().release_on_payment_settled(
                        funding_id=operation_id,
                        purchase_id=bank_quote_id,
                        provider_event_id=event_id,
                        conn=connection,
                    )
            except (CommerceError, CommerceRequestError) as error:
                if str(error) not in {
                    "commerce_unavailable",
                    "provider_sandbox_reviewer_required",
                    "owner_approval_required",
                    "purchase_unavailable",
                    "reservation_closed",
                    "request_unavailable",
                    "seller_onboarding_required",
                    "recipient_key_changed",
                    "registered_recipient_key_required",
                    "funding_provenance_unavailable",
                    "scope_unavailable",
                    "recipient_or_scope_unavailable",
                }:
                    raise
                # Record late funds through the existing frozen original-source refund path.
                await self.store.cancel_funding(funding_id=operation_id, conn=connection)
                await self.store.settle_funding(**receipt_fields)

        await self.store._transaction(settle)


class SourceRefundAccess(ProviderContext):
    async def refund_unused_funding(
        self,
        *,
        payer_user_id: str,
        buyer_app_id: str | None,
        funding_id: str,
        amount_cents: int,
        operation_id: str,
    ) -> dict[str, Any]:
        if type(amount_cents) is not int or amount_cents < 1:
            raise CommerceProviderError("refund_amount_invalid")
        await self._admit(new_activity=False)
        operation_id, funding_id = _operation_id(operation_id), _operation_id(funding_id)

        # Validate delegated payer authority even on a refund/rollback path.
        async def payer(connection: Any) -> None:
            await self.store._wallet(connection, payer_user_id, buyer_app_id, lock=True)

        await self.store._transaction(payer)
        reservation = await self.store.reserve_funding_refund(
            user_id=payer_user_id,
            funding_id=funding_id,
            refund_id=operation_id,
            amount_cents=amount_cents,
        )
        metadata = self._metadata(operation_id, payer_user_id)
        request = {
            "payment_intent": reservation["payment_intent_id"],
            "amount": amount_cents,
            "metadata": metadata,
        }

        def validate(refund: dict[str, Any]) -> None:
            self._validate_object(refund, object_type="refund", metadata=metadata)
            if (
                refund.get("payment_intent") != request["payment_intent"]
                or refund.get("amount") != amount_cents
                or refund.get("currency") != "usd"
            ):
                raise CommerceProviderError("provider_response_mismatch")

        refund = await self._run_operation(
            user_id=payer_user_id,
            operation_id=operation_id,
            kind="refund",
            request=request,
            validate=validate,
            before_create=self._ensure_refund_backing,
        )
        await self.store.settle_funding_refund(
            refund_id=operation_id,
            provider_refund_id=refund["id"],
            status=self._refund_state(refund["status"]),
        )
        return {"refundId": operation_id, "status": refund["status"]}

    async def _ensure_refund_backing(self) -> None:
        # Recovery of an existing provider receipt remains available during a
        # shortfall. A new cash debit must preserve every reserved liability.
        available = self._available_usd(await self.adapter.balance())
        await self.store.treasury_check(available_micro_usd=available * _MICRO_PER_CENT)

    async def preview_source_refund(
        self,
        *,
        payer_user_id: str,
        funding_id: str,
        amount_cents: int,
    ) -> dict[str, Any]:
        funding_id = _operation_id(funding_id)
        if type(amount_cents) is not int or amount_cents < 1:
            raise CommerceProviderError("refund_amount_invalid")

        async def preview(connection: Any) -> dict[str, Any]:
            row = await connection.fetchrow(
                """SELECT l.gross_micro_usd,l.refunded_micro_usd,l.refund_reserved_micro_usd,l.frozen,
                (SELECT COALESCE(sum(child.available_micro_usd),0) FROM scope_commerce_funding_lots child
                 WHERE child.lot_id=l.lot_id OR child.source_lot_id=l.lot_id) AS available_micro_usd
                FROM scope_commerce_funding_lots l
                JOIN scope_commerce_wallets w ON w.wallet_id=l.wallet_id
                WHERE l.funding_id=$1::uuid AND w.payer_user_id=$2""",
                funding_id,
                payer_user_id,
            )
            available = (
                max(
                    0,
                    min(
                        int(row["available_micro_usd"]),
                        row["gross_micro_usd"]
                        - row["refunded_micro_usd"]
                        - row["refund_reserved_micro_usd"],
                    ),
                )
                if row
                else 0
            )
            eligible = (
                row is not None
                and not row["frozen"]
                and amount_cents * _MICRO_PER_CENT <= available
            )
            return {
                "eligible": eligible,
                "availableCents": available // _MICRO_PER_CENT,
                "blockReason": None if eligible else "funding_not_refundable",
            }

        return await self.store._transaction(preview)
