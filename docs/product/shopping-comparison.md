# Shopping offers and owner-priced information

Agent One answers two questions during a purchase. Where is the lowest verified
price, and would an existing or new card improve the decision? An optional
information sale is a separate transaction between the owner and a named
buyer. Buyers cannot pay to improve a card or retailer ranking.

## Search from Agent One

Ask “Find a kettle under $150” in an unlocked Agent One chat, then change the budget
or name a retailer. The shopping tool checks a selected catalog, verifies USD and
reads the available variant before giving a price. For another product category,
a cross-store comparison or a specific retailer outside the catalog, the agent can
use its existing Private Browser. Browser access depends on the host deployment.
A store outage or missing variant should produce a partial result or an explicit
unavailable state. Only the same model and variant support an exact comparison.

Open `/one/shopping?view=catalog` to run the catalog search directly. Choose Mobile Pixels,
Keychron, Apos, Fellow, Hario USA or Allbirds. Only the product words are sent to
the selected store. The optional spending limit is applied locally by the service.
An owner token is required for the native search endpoint. Looking up a price
does not release private information, create a referral, authorize a buyer or move money.

## Try the exact-model comparison

1. Open the signed-in Agent One chat and ask “Where should I buy a new
   Sennheiser HD 600 in the US?” A completed shopping tool call attaches the controls
   to that answer, including after a reload. Choose **Check live prices**, compare retailers,
   then switch to **Card rewards** without leaving the conversation.
   **Full comparison** opens `/one/shopping` for saved offers, optional
   **Accounts & earnings**, and activity on the same HD 600 UPC. Each quote
   has a source and timestamp. Partial outages leave other quotes usable.
2. Expand **Compare card**. Compare the recurring reward in dollars and the
   difference against your current estimate. The public terms are
   [Wells Fargo Active Cash](https://creditcards.wellsfargo.com/active-cash-credit-card/)
   and [Capital One Quicksilver](https://www.capitalone.com/credit-cards/quicksilver/).
   Estimates exclude interest, tax, freight and welcome bonuses. Ownership is
   self-declared. The catalog expires 30 days after editorial review.
3. Use **I already have this card**, enter an issuer-confirmed retailer-specific
   reward, or follow the issuer's public link. A click is not an application.
   Saving interest pins the offer privately. Authenticated preferences and
   asking-price drafts use encrypted vault memory. Session Activity records
   explicit actions without logging balances or transaction details.
4. **Connect a card** opens the secure Wallet flow. **Connect a bank** launches
   the existing authorized Plaid flow. The comparison screen handles no card
   numbers or banking credentials. Neither step authorizes disclosure to a bank.
5. Under **Name your price**, independently choose whether to offer a name,
   email, mailing address, institution and account type, one selected
   transaction, or expressed card interest. The initial $50 ask is editable.
   The draft holds field names and price only. The owner must publish the actual
   slice in Marketplace and approve an actual buyer in Guardian. An inferred
   interest is not a verified purchase, application, or account opening.
6. With two authorized accounts and real funding, review the actual recipient,
   exact values, purpose, duration, net amount and settlement state. Decline the
   request and confirm that the shopping comparison still works. Test retries
   and revocation in the existing Guardian/commerce flow. Without funding the
   truthful state is **unpaid**. Bank arrival is only confirmed by the payment provider.

## Business boundary

The [hussh Marketplace](https://www.hussh.si/marketplace) describes owner-set
prices and no platform cut of the information sale. A bank could separately
pay hussh a contracted referral fee on a verified application, approval or
funding event. No such agreement, attribution integration or conversion event
has been supplied here. Opening public issuer terms does not create a lead or
a commission. The app never promises an instant deposit for linking an account.
Processing, withdrawal and availability conditions come from actual settlement
terms.

## Scope and review checks

One UPC, three merchant sources, two reviewed issuer offers. No estimated
credit eligibility, automatic bank-data resale, fabricated bonus or new payment
rail. Review source coverage, net reward accuracy, return visits, informed
declines, and unexpected disclosures. New paid campaigns require an identified
buyer, funded price, precise scope, expiration and provider-confirmed status.

## Pilot decision

Before expanding the catalog, ask pilot participants to make the same purchase
decision with and without One. Compare time to a source-backed choice and count
how often the quoted item, price and stock status agree with checkout. Record
how many participants return for a second purchase question. Use consenting
pilot observations for these measures. Raw chat and bank activity are unnecessary.

Test commercial demand separately. Ask one named buyer to price a particular
field set, purpose and access period. A recurring subscription also needs
renewal terms and revocation that stops future access. Reconcile the first
funded, owner-approved payment before reporting revenue or user earnings.
Track the proportion of owners who can correctly name the buyer and the fields
requested before approving. A participant can complete the purchase comparison
and decline every commercial request.

## Verify a change

From `consent-protocol`, run
`uv run --frozen --group dev pytest -q tests/test_shopping_comparison.py tests/test_shopping_api.py tests/test_shopping_chat_tool.py`.
From `hushh-webapp`, run
`npm test -- components/agent/__tests__/shopping-chat.test.tsx --maxWorkers=1`.
In a signed-in development chat, ask for the lowest HD 600 price, then ask
“What would Quicksilver earn at that store?” Check the retailer, dollar amount
and timestamp against the source. New spoken or private-pod turns use their
existing capabilities. The comparison tool is enabled for typed hub chat only.

### Reproduce edge cases

| Case | Expected result |
| --- | --- |
| The same merchant variant ID appears twice with conflicting prices | That retailer is unverified regardless of row order. |
| A listing is sold out, has the wrong UPC or currency, or returns a zero, string, or out-of-range price | It contributes no price to the comparison. |
| The retailers time out, return invalid JSON, or rate-limit the lookup | The API reports each unavailable source. If all fail, the UI shows no winning price or estimated reward. |
| Two verified retailers have the same lowest price | Both prices are shown in a stable alphabetical order. |
| The owner clicks refresh twice, or a later refresh fails | Only one request is in flight. A failed refresh clears the earlier live quote and enables retry. |
| The feature is disabled during an existing chat | A subsequent tool call stops before validating credentials or contacting a merchant. |
| The issuer review period ends | Card estimates leave the catalog until someone reviews the terms again. |
| An answer includes the shopping link without a completed lookup, or the lookup belongs to a different product | The answer stays readable and no comparison controls appear. |
| A completed turn is reopened | The owner can request fresh prices from the restored controls. Opening history never starts a retailer lookup. |
