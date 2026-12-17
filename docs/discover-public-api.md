# Flutter Discover public API

Anonymous, unauthenticated listing search and detail for the Drevvy shopper app
(`apps/drevvy-app`). Host: the Next.js app served at `https://api.drevvy.com`
(Vercel project for `apps/drevvy-backend`).

These routes are **not** the existing key-gated inventory API. The mobile app
must **not** send `INVENTORY_SEARCH_API_KEY`, `x-api-key`, or a Bearer inventory
key. No dart-define secret is required. A shopper JWT is optional. When
`Authorization: Bearer <supabase access token>` verifies with Supabase
`auth.getUser`, the per-IP minute and day buckets are skipped and that
request is not counted in them. A missing, invalid, or expired token keeps
the anonymous per-IP limits and does not 401. The JWT does not unlock
Market Intelligence or save. Global buckets still apply.

Base path: `/api/public/discover`

| Route | Auth | Upstream |
| --- | --- | --- |
| `POST /api/public/discover/search` | optional shopper JWT; anonymous IP + global limits | MarketCheck `search_active_cars` |
| `GET /api/public/discover/listings/{id}` | optional shopper JWT; anonymous IP + global limits | MarketCheck listing shell only |
| `POST /api/query/chat-search` | **not** exposed here | — |

Ask / chat-search stays on the existing key-protected route. See [Ask / chat-search](#ask--chat-search-not-in-this-beta).

Protected routes that this contract does **not** open:

- `POST /api/inventory/search`, `GET /api/inventory/detail/{id}`, `POST /api/query/chat-search` — still require `INVENTORY_SEARCH_API_KEY`
- `POST /api/consumer/keys/market-save`, `GET|POST /api/consumer/saved-cars` — still require a shopper Supabase JWT
- `/api/dealer/*`, `/api/admin/*` — unchanged

## Headers

Request:

- `Content-Type: application/json` on POST
- No API key header
- `Authorization: Bearer <supabase access token>` optional. CORS allows `Authorization`. A verified shopper token skips per-IP limits. Anything else is anonymous.

Every response includes:

| Header | Meaning |
| --- | --- |
| `RateLimit-Limit` | Max hits in the first window checked (anonymous: per-IP minute; verified shopper: global minute) |
| `RateLimit-Remaining` | Hits left in that window |
| `RateLimit-Reset` | Unix seconds when that window resets |
| `RateLimit-Policy` | `ip;w=60, global;w=60, ip-day;w=86400, global-day;w=86400` |
| `Retry-After` | Seconds to wait (429 only) |
| `Access-Control-Allow-Origin` | `*` (Flutter web) |
| `Access-Control-Expose-Headers` | The rate-limit headers above |

`OPTIONS` is allowed for CORS preflight and does not consume a token.

## Limits

| Route | Per IP / 60s | Global / 60s | Per IP / day | Global / day |
| --- | --- | --- | --- | --- |
| Search | 20 | 120 | 200 | 4,000 |
| Detail | 40 | 240 | 400 | 8,000 |

The per-IP columns apply to anonymous callers and to requests whose `Authorization` header is missing, invalid, or expired. A verified shopper JWT skips both per-IP windows and is not counted in them. Global windows still apply to signed-in and anonymous requests. At most one MarketCheck search runs per request.

Invalid requests still consume a token (abuse control). MarketCheck is not called until the request is valid and under limit. A request rejected by its per-IP window does not increment the global counters; only allowed requests count toward those caps. If the durable counter is missing or errors in production or on Vercel preview, the route returns `503 RATE_LIMIT_UNAVAILABLE` and does not call MarketCheck. IPv6 clients are keyed by /64.

Search cost caps (enforced before MarketCheck):

- `radius_miles` default 25, integer 1–100 (same bounds as Ask `radiusMiles`)
- `page_size` default 10, max 20
- `page` default 1, max 10
- Filters are allow-listed and `.strict()` (unknown keys → 400)
- Ask may hand its public `filters` object to this route. Comma-separated `make` and `model` are one search. `exteriorColor`, `drivetrain` (`AWD|4WD|FWD|RWD`), `seatingCapacity` (integer 1–15), `seatingAtLeast` (`1` or `true`, with `seatingCapacity` as the minimum), `thirdRow` (`1` or `true`), `powertrainType`, `fuelType` (`Diesel`), and camelCase price/year/miles/body aliases use the same allowlists as Ask. A value outside those lists is 400. `filters.radiusMiles` (1–100), when present, is the search radius.
- Detail loads the **listing shell only** (no VIN decode, no history, no MarketCheck Price)

MarketCheck sales terms forbid caching inventory search and listing detail. These routes do not store those payloads. Simultaneous identical in-flight calls are coalesced by the existing MarketCheck client; that is not a cache.

## POST `/api/public/discover/search`

### Request

```json
{
  "latitude": 35.2271,
  "longitude": -80.8431,
  "radius_miles": 25,
  "page": 1,
  "page_size": 10,
  "filters": {
    "make": "Toyota",
    "model": "RAV4",
    "trim": "XLE",
    "year": 2021,
    "year_min": 2019,
    "year_max": 2024,
    "price_min": 15000,
    "price_max": 35000,
    "miles_max": 60000,
    "condition": "used",
    "body_type": "SUV"
  }
}
```

| Field | Rules |
| --- | --- |
| `latitude`, `longitude` | Required. Finite numbers. Lat `[-90, 90]`, lng `[-180, 180]`. `(0, 0)` is rejected. |
| `radius_miles` | Integer 1–100. Default 25. Ask uses the same bounds. |
| `page` | Integer 1–10. Default 1. |
| `page_size` | Integer 1–20. Default 10. |
| `filters.make` / `model` / `trim` | Optional strings. One name matches the printable pattern. `make` and `model` may be a comma list of catalog names (`Honda,Toyota`), which is one MarketCheck search. |
| `filters.year` | Integer 1990–(current year + 1). Do not send with `year_min`/`year_max`. |
| `filters.year_min` / `year_max` | Same year range. `year_min` ≤ `year_max`. |
| `filters.price_min` / `price_max` | Integers 0–500000. `price_min` ≤ `price_max`. |
| `filters.miles_max` | Integer 0–400000. |
| `filters.condition` | `new` \| `used` \| `certified` |
| `filters.body_type` / `bodyType` | One of: `Pickup`, `SUV`, `Sedan`, `Minivan`, `Cargo Van`, `Passenger Van`, `Coupe`, `Hatchback`, `Wagon`, `Convertible` |
| Ask aliases | `minPrice`, `maxPrice`, `minYear`, `maxYear`, `maxMiles` match the snake_case fields. `exteriorColor` is short color text. `drivetrain` is `AWD`, `4WD`, `FWD`, or `RWD`. `seatingCapacity` is an integer 1–15. `seatingAtLeast` is `1` or `true` and means that many seats or more. `thirdRow` is `1` or `true` (7 or 8 seats). MarketCheck `seating_capacity` is one integer, so a multi-value seat request sends the minimum. `powertrainType` is `BEV`, `HEV`, `PHEV`, `MHEV`, `FCEV`, `EREV`, or `Combustion`. `fuelType` is `Diesel`. `radiusMiles` is an integer 1–100. `location` is a place name and is not sent to MarketCheck. |

Unknown fields, ZIP geocoding, filter arrays, and `bounds` are not accepted. Send device GPS (or a city centroid the app already has). ZIP → lat/lng is a later client concern.

### Success `200`

```json
{
  "success": true,
  "data": {
    "listings": [
      {
        "id": "ABC123",
        "vin": "4T1B11HK5JU123456",
        "price": 28990,
        "miles": 41200,
        "msrp": 32110,
        "inventory_type": "used",
        "dom_active": 12,
        "dist": 8.4,
        "build": {
          "year": 2021,
          "make": "Toyota",
          "model": "RAV4",
          "trim": "XLE",
          "body_type": "SUV"
        },
        "media": {
          "photo_links": ["https://images.marketcheck.com/example.jpg"]
        },
        "car_location": {
          "city": "Charlotte",
          "state": "NC",
          "latitude": 35.21,
          "longitude": -80.85
        },
        "colors": {
          "exterior_color": "White",
          "interior_color": "Black"
        }
      }
    ],
    "pagination": {
      "page": 1,
      "page_size": 10,
      "total": 42,
      "total_pages": 5,
      "has_next_page": true,
      "has_previous_page": false
    }
  }
}
```

`inventory_type` is `new`, `used`, or `cpo` (certified). `dist` is miles from the request lat/lng. Listings without a VIN or id are dropped. Empty `listings` with `success: true` means no matches — not an error, and not demo data.

Search rows include `build.powertrain_type` (`Hybrid`, `Plug-in Hybrid`, `Electric`) and `build.seating_capacity` when the listing or the active powertrain filter supports them. A hybrid whose fuel string is `Unleaded` is labeled `Hybrid` instead of showing Unleaded as the fuel. `data.appliedFilters` is `[{ key, label }]`, the same chip list Ask returns beside `filters`. It is not sent back as search input. Exact model years are `minYear` and `maxYear` set to that year so See-all keeps the year. Known values of known keys are coerced before the strict check (`Hybrid` → `HEV`, `cpo` → `certified`, `Truck` → `Pickup`). Unknown keys are still 400. `GET /api/public/discover/listings/{id}` is 404 `LISTING_NOT_FOUND` when MarketCheck has no shell for that id, and 400 `INVALID_ID` when the id is not a listing id.

`pagination.total` is the real match count, not the page cap. `pagination.total_pages` only counts pages this route will serve (`page` max 10, `page_size` max 20, one MarketCheck call per request). `has_next_page` is true when `page` is below `total_pages`, including when this page returns fewer than `page_size` listings. A `used` search sends `exclude_certified`, and a price bound starts at $1, so certified and zero-price rows are filtered by MarketCheck instead of removed after the fetch. When that window is shorter than the match count, `pagination.title` is `Showing 100 of 288` (the reachable count, then the real total). Otherwise it is `288 cars`. Use `title` for the list heading.

Photo URLs never include `api_key`. Credentialed MarketCheck image hosts are rewritten to the signed proxy `/api/inventory/photo`. Those links last 24 hours and accept only `u`, `e`, and `s`. The proxy uses its own per-IP limiter (240/minute, 4,000/day), not the Discover search limiter, so a shopper JWT on search or detail does not change photo limits. When the database reports the rate-limit table or function is missing (`42P01`, `42883`, `PGRST202`, `PGRST205`), that route uses the per-instance memory limiter with the same caps and logs `photo_rate_limit_missing_relation`. Missing Supabase env and every other limiter error still return `503` without fetching. Discover search and detail do not use this fallback. IPv6 clients share a /64.

## GET `/api/public/discover/listings/{id}`

Path `{id}`: `[A-Za-z0-9_-]{4,64}`.

No `sections`, `vin`, or enrichment query params. The listing shell is enough for a VDP photo/price/spec card. Market Intelligence, rooftop match, dealer chat, and save are **not** on this route.

### Success `200`

Same listing object as search, plus optional `build` spec fields (`drivetrain`, `powertrain_type`, `engine`, `city_mpg`, `highway_mpg`, `seating_capacity`) and optional `extra.features` (capped, contact-scrubbed). `dist` is omitted (no search origin).

## Field allow-list

Returned keys only:

- listing: `id`, `vin`, `price`, `miles`, `msrp`, `inventory_type`, `dom_active`, `dist`, `build`, `media`, `car_location`, `colors`, `extra`
- `build`: `year`, `make`, `model`, `trim`, `body_type`, `drivetrain`, `powertrain_type`, `engine`, `city_mpg`, `highway_mpg`, `seating_capacity`
- `media`: `photo_links`
- `car_location`: `city`, `state`, `latitude`, `longitude`
- `colors`: `exterior_color`, `interior_color`
- `extra`: `features`

Never returned (not exhaustive): dealer name, phone, email, website, street, hours, rating, dealer id, salesperson, `vdp_url`, `stock_no`, Carfax flags, fees, rooftop / network match, seller comments, description, MarketCheck Price, VIN history, API keys.

Flutter `Listing.fromJson` already treats `dealer` as optional. Do not send `dealer`. A later wiring PR should keep `vin` required (this API omits VIN-less rows) and ignore unknown keys.

## Errors

Every error:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_REQUEST",
    "message": "latitude and longitude are required."
  }
}
```

| Status | `error.code` | When |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Not JSON, unknown fields, malformed body |
| 400 | `INVALID_LOCATION` | Missing/out-of-range/zero-island coordinates or radius |
| 400 | `INVALID_FILTERS` | Filter type, range, or `body_type` / `condition` |
| 400 | `INVALID_PAGINATION` | `page` or `page_size` out of range |
| 400 | `INVALID_ID` | Listing id does not match `[A-Za-z0-9_-]{4,64}` |
| 404 | `LISTING_NOT_FOUND` | Id is well-formed but MarketCheck has no listing |
| 429 | `RATE_LIMITED` | IP or global window exhausted |
| 502 | `UPSTREAM_ERROR` | MarketCheck failed, quota, or timeout. No demo fallback. |
| 503 | `RATE_LIMIT_UNAVAILABLE` | Durable limiter is missing or errored. Production and Vercel preview do not call MarketCheck. |

Messages are safe to show in the app. They never include secrets or upstream payloads.

## Flutter wiring (later PR)

```dart
// No x-api-key. No dart-define inventory key.
// Signed-in Home should also send Authorization: Bearer <supabase access token>
// so Discover skips the per-IP buckets. Flutter DiscoverClient does not send it yet.
final uri = Uri.parse('$apiBaseUrl/api/public/discover/search');
final response = await http.post(
  uri,
  headers: const {'Content-Type': 'application/json', 'Accept': 'application/json'},
  body: jsonEncode({
    'latitude': lat,
    'longitude': lng,
    'radius_miles': filters.radiusMi ?? 25,
    'page': 1,
    'page_size': 10,
    'filters': {
      if (filters.makes.isNotEmpty) 'make': filters.makes.first,
      if (filters.models.isNotEmpty) 'model': filters.models.first,
      if (filters.yearMin != null) 'year_min': filters.yearMin,
      if (filters.yearMax != null) 'year_max': filters.yearMax,
      if (filters.priceMax != null) 'price_max': filters.priceMax,
      if (filters.milesMax != null) 'miles_max': filters.milesMax,
      if (filters.condition != null) 'condition': filters.condition,
      if (filters.bodyTypes.isNotEmpty) 'body_type': filters.bodyTypes.first,
    },
  }),
);
```

On 429, wait `Retry-After` seconds (fallback: `RateLimit-Reset`). Map `data.listings` through `Listing.fromJson`. Do not call `/api/consumer/keys/market-save` or `/api/consumer/saved-cars` without a shopper session.

`DrevvyConfig.apiBaseUrl` already exists. Point it at the API origin. Do not add `INVENTORY_SEARCH_API_KEY` to dart-define.

## Ask / chat-search (not in this beta)

Anonymous Ask would need the AI Gateway (`AI_GATEWAY_API_KEY` / `VERCEL_OIDC_TOKEN`), query parse, geocode, MarketCheck, and an assistant completion per message. Cost and prompt-injection exposure are much higher than a structured search POST. Bounding it safely means a separate, stricter quota, a token cap, and no tool-calling that can reach dealer or save routes.

This beta leaves Ask on `POST /api/query/chat-search` (shared key, iOS). Flutter Shop search uses the public Discover routes. A later signed-in Ask can use the shopper JWT plus per-user caps.

## Server env (names only)

The new routes read these **server** variables. None of them go in the app.

| Name | Role |
| --- | --- |
| `MARKETCHECK_API_KEY` | Upstream MarketCheck. Required for 200s. |
| `MARKETCHECK_MCP_URL` | Optional. Defaults to the hosted MCP URL. |
| `NEXT_PUBLIC_SUPABASE_URL` | Durable rate-limit store. |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role writes to the rate-limit table. |
| `DREVVY_PUBLIC_ORIGIN` | Optional. Absolute origin for signed photo URLs. |

`INVENTORY_SEARCH_API_KEY` is **not** required and must not be placed in the Flutter app for these routes. `AI_GATEWAY_API_KEY` is unused here.

Preview: if `MARKETCHECK_API_KEY` is missing, search and detail return `502 UPSTREAM_ERROR` only after the durable limiter allows the request. Do not copy production secrets into Preview from this change.

Production (`NODE_ENV=production`) and Vercel preview/production return `503 RATE_LIMIT_UNAVAILABLE` when `NEXT_PUBLIC_SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` is missing, or when the durable counter errors. That includes a missing `public_discover_rate_limits` table on Discover search and detail. The 503 does not call MarketCheck. The photo proxy is the only route that may use the per-instance counter before that migration exists, and only for the missing-relation codes above. Local development (`NODE_ENV=development` or `test`) may use a process-local counter so one dev server still enforces the same caps. That counter is not multi-instance durable and is not used for production or preview Discover traffic.

The counter migration is `supabase/migrations/20261120120000_public_discover_rate_limits.sql`. This change does not apply it.

Detail ignores a client `x-drevvy-subject` header. There is no shopper session on this route to validate it against, and the value would only spoof usage attribution.
