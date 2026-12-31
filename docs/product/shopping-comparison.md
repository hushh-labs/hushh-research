# Shopping with One

Shopping gives the owner value before asking them to share anything. A person can ask for a kettle under $150, lower the budget to $100, inspect the exact retailer variant, and estimate a reward using their own card rate. A saved preference such as “I want repairable appliances” may be useful to a buyer. Saving it expresses interest. Only a separate, owner-approved subscription grants the buyer scoped access.

## Try the development workflow

1. Use an unlocked development account connected to its Private Pod. Ask One “Find a kettle under $150.” Follow up with “What if my budget is $100?” and “My card earns 2%.” Check the retailer, variant, source link, price and observation time. Tax, shipping and actual issuer eligibility can change the final cost.
2. Open Shopping from Marketplace. Enter a product using its supported catalog. Follow an internal link and navigate back with the same unlocked vault. A disabled feature, disconnected Pod or unavailable store should leave a clear recovery path.
3. Review commercial requests in Marketplace and Guardian. Check the recipient, data scope, permitted use, price and term. A person can decline a request and continue shopping. Wallet and bank connections are optional and convey no buyer rights.
4. With an issued shopping subscription, open its record, inspect logged access, then stop it and retry the stop. The subscription token must refuse subsequent access. Guardian shows the status of the separate underlying grant. Payment requires independent settlement confirmation.

The [public shopping walkthrough](https://agent-one-shopping-nirmeet-review.tastytrout513.chatgpt.site/) illustrates the purchase conversation without an account. Use the native development app to verify Pod custody, vault navigation and account-scoped consent. The public walkthrough cannot verify those contracts.

## Ownership and failure handling

| Surface | Responsibility |
| --- | --- |
| Private Pod and shopping skill | Private Sandbox and BYOC admit the owner before reading up to 2,048 bytes over at most five seconds. The agent rechecks access before each retailer request batch and before showing the result. The chosen retailer receives product search words. The budget is applied to the results. Chat uses the existing presenter and Morphy One A2UI catalog. |
| Retailer lookup | Request identity encoding, reject compressed responses, and count raw bytes before parsing. Each lookup also limits request count, duration and result count. Reusing a fresh retailer response must preserve its observation time. An outage, invalid price, unsupported catalog or missing variant must never become a winning offer. |
| Owner workspace | Use client-side navigation, shared Morphy controls and paged lists. A restored price stays visible with its timestamp. Merchant links and repeat searches require a current result; the owner can start a fresh search from the form. Locking the vault or changing owners must clear access to that copy. |
| Consent and commerce | The control plane authorizes and records access. Each query selects a bounded page of the owner’s records before checking shopping scope or ranking matching events. A page can be empty and still have a continuation. Activity history requires the separately reviewed owner/time/ID index in migration 509. If it is missing, invalid or has the wrong definition, history returns a retryable 503 before scanning the ledger. Product search remains available. A database read deadline lets the owner retry a slow history lookup while the last successful copy stays visible. The product keeps a proposed price, card reward estimate, and settled payment distinct. |

## What to measure

For the owner, measure time to a source-backed choice, agreement with the retailer at checkout and whether the shopper returns with a second question. For the buyer, validate willingness to pay for one specific preference with a named recipient, purpose and term. A funded subscription and a renewal are the first credible commercial evidence. Aggregate pilot outcomes without collecting raw chats, balances or transaction histories.

## Acceptance checks

- **Custody:** run the shopping tool with an authenticated Pod owner. Repeat without the owner session, with the feature disabled, and on the Shared Hub. Only an admitted Pod lookup should reach a retailer.
- **Chat:** confirm a checked result uses the built-in A2UI path. Reopen chat history and confirm it does not issue another retailer request. Open buyer controls from their owner workspace.
- **Navigation and display:** use both narrow and wide viewports. Test keyboard entry, tabs, swipe, back navigation, slow refresh and failed refresh. The focused field and submit action should remain usable; the vault should remain unlocked across internal navigation.
- **Bounds:** repeat a search within the cache window, try an oversized response, and page past the first group of subscriptions and access events. Page across windows containing no matching records. Check for missing or duplicate results and confirm that refresh preserves the loaded depth.
- **Consent:** test two owners, an unrelated data scope, a repeated stop, and a read after revocation. Lock the vault or switch owners during transport setup and confirm that the pending read or Stop is never sent. Opening a retailer link, saving an interest, and drafting commercial terms must never issue a grant or report income.

### Run the focused tests

With the repository development dependencies installed, run the following from the repository root.

```sh
(cd consent-protocol && .venv/bin/python -m pytest -q tests/test_pod_shopping_admission.py tests/test_shopping_api.py tests/test_shopping_search.py tests/test_shopping_chat_tool.py tests/test_information_subscriptions.py)
(cd hushh-webapp && ./node_modules/.bin/vitest run components/shopping/__tests__ __tests__/services/pod-app-access.test.ts)
./bin/hushh docs verify
```

For database-backed access, pagination and read-timeout checks, set `ONE_COMMAND_TEST_DATABASE_URL` to a disposable PostgreSQL instance on localhost with a database and database-creation-enabled role both named `command_test` and run `tests/test_information_subscriptions_postgres.py` from the backend. The native feature is enabled in development and can be disabled with `SHOPPING_COMPARISON_ENABLED=0` on the Pod and `NEXT_PUBLIC_SHOPPING_COMPARISON_ENABLED=0` in the web build.
