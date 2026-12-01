# QA glass desk

The shopper override stays off until all three variables are set on the backend. Names only. Do not put a rooftop id, a shopper id, or a listing id in this file or in git.

- `DREVVY_QA_GLASS_DESK`
- `DREVVY_QA_ROOFTOP_ID`
- `DREVVY_QA_SHOPPER_IDS`

`DREVVY_QA_LISTING_IDS` is optional. When it is unset, every listing is in scope. A malformed value keeps the override off.

`DREVVY_QA_GLASS_DESK` must be the character `1`. `DREVVY_QA_ROOFTOP_ID` is one uuid. `DREVVY_QA_SHOPPER_IDS` is a comma-separated uuid list. The user id is the one `auth.getUser` returns.

These SQL files are in `supabase/migrations` and are not applied by CI. Do not apply them until Security and DW approve:

- `supabase/migrations/20261201193000_qa_allowlist_match_method.sql`
- `supabase/migrations/20261201193100_shopper_deal_hidden_at.sql`

Until the match-method file is applied, inserting `match_method = qa_allowlist` fails the existing check. Until the hidden-at file is applied, `PATCH /api/consumer/deals/{id}` with `{ "hidden": true }` returns `hidden_schema_pending` and the deal list stays unchanged.
