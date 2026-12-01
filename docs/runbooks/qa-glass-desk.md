# QA glass desk

The shopper override stays off until all three variables are set on the backend. Names only. Do not put a rooftop id, a shopper id, or a listing id in this file or in git.

- `DREVVY_QA_GLASS_DESK`
- `DREVVY_QA_ROOFTOP_ID`
- `DREVVY_QA_SHOPPER_IDS`

`DREVVY_QA_LISTING_IDS` is optional. When it is unset, every listing is in scope. A malformed value keeps the override off.

`DREVVY_QA_GLASS_DESK` must be the character `1`. `DREVVY_QA_ROOFTOP_ID` is one uuid. `DREVVY_QA_SHOPPER_IDS` is a comma-separated uuid list. The user id is the one `auth.getUser` returns.

The chat still resolves the listing through the server lookup. The request `listingUrl` is not a match input, and the request vehicle is not stored. When that lookup has year, make, model, and price, the deal snapshot is those fetched facts. When it has year, make, and model and no price, the snapshot stores only those three fields. Client price, VIN, and thumbnail are not written. A lookup without year, make, or model returns `409 listing_incomplete` before a key is spent.

Allowlist only fresh test accounts with no existing real conversations. If that shopper already has a `shopper_dealer_conversations` row whose `match_method` is not `qa_allowlist`, starting the chat returns `409 qa_shopper_has_real_thread` before a key is spent and does not change the row. Posting on that thread returns `409 qa_shopper_real_thread`, writes no message, and does not notify the rooftop. The stored method stays, so a bought outcome still records the close fee.

These SQL files are held in `supabase/held`. They are not migrations. Do not move them into `supabase/migrations`. Files there can be applied on merge. Do not apply these until Security and DW approve:

- `supabase/held/qa_allowlist_match_method.sql`
- `supabase/held/shopper_deal_hidden_at.sql`

Until the match-method file is applied, inserting `match_method = qa_allowlist` fails the existing check. Until the hidden-at file is applied, `PATCH /api/consumer/deals/{id}` with `{ "hidden": true }` returns `hidden_schema_pending` and the deal list stays unchanged.
