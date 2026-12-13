-- Phase 2B: one self-serve or QA rooftop per canonical website URL.
-- Additive partial unique index. Does not rewrite existing rows and does
-- not touch dealer_alias_domains. Application code stores
-- https://<registrable-domain> on new claims. Do not apply this from app code.

create unique index if not exists dealerships_self_serve_website_uidx
  on public.dealerships (lower(marketcheck_website_url))
  where marketcheck_website_url is not null
    and onboard_source in ('self_serve', 'qa');
