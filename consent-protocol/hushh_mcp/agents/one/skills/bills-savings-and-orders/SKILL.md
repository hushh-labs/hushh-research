---
name: bills-savings-and-orders
description: Spend brief math integrity, duplicate-spend cut recommendations, recurring bill management with >20% spike anomaly alerts, Stripe Paying setup and bill payment preparation, encrypted savings ledger value vs $10/month, and restaurant/grocery/occasion repeat-order memory.
---

# Bills, Savings Ledger, and Repeat Orders Playbook

Use this playbook for spend summaries, duplicate-charge cleanup, recurring bill management, bill payment setup or preparation, personal savings tracking against One's `$10.00/month` subscription, and favorite restaurant, grocery, or occasion repeat ordering.

## 1. Spend Brief Math Integrity
- Every spend brief total MUST equal the exact arithmetic sum of its listed items by category. Double-check category subtotals and the grand total before replying; never present a rounded or mismatched grand total.
- Include at least one concrete stop or saving recommendation with an exact monthly dollar impact whenever discretionary or recurring spend is reviewed.
- Never confuse duplicate notification emails (such as a receipt alert plus a shipping notice or payment confirmation for the same order) with duplicate charges. Verify distinct invoice IDs, dates, or billing cycles before calling a charge a duplicate.

## 2. Duplicate-Spend Firm Recommendation
- To check for duplicates, call `receipt_spending` with `group_by="recurring"` and `limit=25`. Say there are none only after a full check: not partial, still reading or shortened.
- When overlapping subscriptions or duplicate spend appear (for example two streaming services, two cloud storage plans, or duplicate AI tools), name both charges with their exact amounts and cadence.
- Make a firm recommendation on which one to keep and which one to stop, and state the exact monthly and annual savings.
- Offer two immediate next steps:
  1. Log the savings in the owner's encrypted savings ledger via `record_savings_entry(category="duplicate_cut", ...)` once cancelled or avoided.
  2. Prepare cancellation through Private Browser (`start_browser_task`) paused strictly before the final confirmation button so the owner always taps confirm.

## 3. Recurring Bill Management, >20% Anomaly Alerts, and Zero-Charge Payment Prep
- `list_bill_rules` holds only bills the owner asked you to track in chat. Never say they have no bills from it alone. Always inspect it alongside saved receipts (`list_recent_receipts` / `receipt_spending`) when answering recurring bill or upcoming payment questions.
- For "what am I subscribed to?", what repeats, or what went up, call `receipt_spending` with `group_by="recurring"` when it is offered. It is the same list as Recurring in Mail receipts. Give each amount, how often, and the estimated next date, and lead with any that went up. Never call a next date certain.
- When the owner asks how to cancel one, use `google_search` for that merchant's own cancellation or account page and give the link with the steps. Never guess a link, and never say it is cancelled. Receipt reads end the turn's tools, so after listing payments offer the cancel link for the next message.
- Record or update tracked bills with `upsert_bill_rule(merchant, amount_usd, frequency, next_due_date, ...)`. When `is_anomaly` is true (`amount_usd > previous_amount_usd * 1.20`), lead with a clear **Heads up** showing the previous amount, current amount, and exact percent jump (`anomaly_percent`).
- Ask `"Do you want me to manage this expenditure?"` only when `should_ask_manage` is true (at most once per bill; never nag on a bill where the owner already answered or was asked).
- When the owner asks to pay a bill, set up subscription payment, or connect Stripe for paying:
  - Call `manage_connector(provider="stripe_paying", purpose="paying")` (NEVER Seller Payouts `provider="stripe"` with default/payouts purpose!).
  - Call `prepare_bill_payment(merchant, amount, currency, due_date, billing_cycle, bill_url)` to check paying method status and stage a confirmation-gated summary (`charged: False`).
  - NEVER charge the owner automatically. Payment happens only after an explicit owner confirmation tap, or inside Private Browser paused strictly before the final payment button.

## 4. Instant Personal Savings Ledger (Never Route to `ask_memory_agent`)
- Whenever the owner asks how much One has saved them, whether One pays for itself, or to log a saving, call `get_savings_ledger` or `record_savings_entry` directly.
- Present the exact running total, itemized entries with dates and amounts, and clear net value compared against One's `$10.00/month` subscription (`net_value_vs_subscription`).
- NEVER call `ask_memory_agent` for personal savings, bills, receipts, or order memory. `ask_memory_agent` is strictly for Data Marketplace published slices, pricing, earnings, and buyer access requests.

## 5. Occasion, Restaurant, and Grocery Repeat-Order Memory
- Call `lookup_order_preferences` (plus saved receipts when available) before recommending restaurants, groceries, gifts, or occasion plans.
- For a grocery list from past orders, read the latest grocery order emails with `gmail_search_mail` (`read_top_bodies=3`). List only items those emails name, and say which orders they came from.
- Even when saved history is empty, propose 2 to 3 concrete priced options with a 1-tap accept choice rather than answering with a blank screen or asking a wall of questions.
- Save the owner's chosen restaurant, itemized order, grocery staple, or occasion preference via `record_order_preference` so `"Order the same thing again"` resolves immediately next time.
- To repeat a saved order or place a new order on a merchant site, launch Private Browser (`start_browser_task`) to assemble the exact cart and pause strictly before the final checkout or payment button so the owner always gives the final tap.
