# Issued maintenance evidence

Activation requires Kushal's separate, explicit yes. Before asking, show
the pre-run counts and total amounts by currency, with credits separate.
Include work the first run can mark refundable or due. Queue rows alone
can understate those totals.

After activation, [verify the issued job](README-production.md#verify-a-replacement-without-triggering-it)
without triggering a run. Record the last successful Cloud Scheduler
`AttemptFinished` UTC timestamp, scheduler status, HTTP status and serving
revision. Flag any later failed attempt.
Match HTTP 200 to durable receipts and outcomes for `document_deliveries`,
`refunds`, `owner_payouts` and `packet_orders`. Missing, disabled, unavailable
or timed-out workers leave success unproven.

Compare read-only counts before and after the run, including zeros. Use the
serving Stripe mode and report only aggregates, never user or owner identities
or payment identifiers.

| Waiting work | Drive | Packet orders (`pkm_packet_orders`) |
| --- | --- | --- |
| Refunds | `drive_request_payment_refunds` with status `queued`, `dispatching`, `pending` or `unknown` | `status = 'refund_pending'` |
| Owner transfers | `drive_request_owner_payouts` with `settlement_method = 'stripe_transfer'` and status `due`, `awaiting_account`, `dispatching` or `unknown` | `status = 'paid'` and `owner_earning_status = 'due'`, including legacy credit earnings in live production |

Join Drive refunds to `drive_request_payment_obligations` by `request_id` for
Stripe mode and the amount of legacy full refunds with no recorded amount.
Sum cash refunds in `amount_cents` and credit refunds in `credits_spent`. Sum
transfers using `owner_earning_cents` for Drive and
`max(0, amount_cents - platform_fee_cents)` per packet. Report failed and
manual-review items separately. An empty queue alone cannot prove settlement.
