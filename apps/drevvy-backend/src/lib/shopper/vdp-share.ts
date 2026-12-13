import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Metadata } from 'next';
import * as React from 'react';

import { fetchMarketCheckListing } from '@/lib/marketcheck/listing-car';
import { ListingCarLimitUnavailable, ListingCarRateLimited } from '@/lib/marketcheck/listing-car-limit';
import { MarketCheckUpstreamError, McpQuotaError, McpRateLimitError } from '@/lib/marketcheck/mcp-client';
import { isPrivateAddress, toClientPhotoUrl } from '@/lib/marketcheck/photos';
import { rateLimitIpKey } from '@/lib/public-discover/client-ip';
import { DISCOVER_DAY_MS } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';
import { takeDurableLimits } from '@/lib/shopper/durable-rate-limit';

/**
 * Public share card for https://www.drevvy.com/cars/<listingId>.
 *
 * The installed apps register the drevvy:// scheme for creator attribution
 * (`drevvy://open?c=&v=`). They do not register a universal link or a route
 * that opens a listing, so the share CTA is /get, the same smart link the
 * marketing site already uses.
 *
 * Listing detail is read with the existing GET /v2/listing/car helper and is
 * not stored. That GET is cache: 'no-store', so React cache() is what keeps
 * generateMetadata and the page on one upstream call per request.
 * The call spends its own daily windows on the existing Discover counter
 * (a global cap and a per-IP cap). Those windows are not the deal/OTD buckets.
 */

export const SHARE_LISTING_ID_MAX = 128;
export const SHARE_LISTING_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
export const SHARE_PAGE_ORIGIN = 'https://www.drevvy.com';
export const SHARE_FALLBACK_TITLE = 'View this car on Drevvy';
export const SHARE_FALLBACK_DESCRIPTION = 'This listing may have sold or is temporarily unavailable.';
export const SHARE_GET_APP_LABEL = 'Get the Drevvy app';

/** Separate from the deal/OTD buckets (`mc:car:shop:*`). Same counter, own windows. */
export const SHARE_LISTING_GLOBAL_PER_DAY = 2_000;
export const SHARE_LISTING_IP_PER_DAY = 100;

const LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .'+&()/-]{0,79}$/u;
const PLACE_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M} .'-]{0,39}$/u;
const VIN_TOKEN = /^[A-HJ-NPR-Z0-9]{17}$/i;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_PATTERN = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}/;
const URL_PATTERN = /https?:\/\/|www\./i;

const priceFormat = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});
const milesFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export type PublicShareListing = {
  status: 'available';
  title: string;
  description: string;
  priceLabel: string | null;
  mileageLabel: string | null;
  locationLabel: string | null;
  photoUrl: string | null;
};

export type PublicShareUnavailable = {
  status: 'unavailable';
  title: typeof SHARE_FALLBACK_TITLE;
  description: typeof SHARE_FALLBACK_DESCRIPTION;
};

export type PublicShareView = PublicShareListing | PublicShareUnavailable;

export function parseShareListingId(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > SHARE_LISTING_ID_MAX) return null;
  if (!SHARE_LISTING_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function sharePageUrl(listingId: string): string {
  return `${SHARE_PAGE_ORIGIN}/cars/${encodeURIComponent(listingId)}`;
}

function unavailableView(): PublicShareUnavailable {
  return {
    status: 'unavailable',
    title: SHARE_FALLBACK_TITLE,
    description: SHARE_FALLBACK_DESCRIPTION,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function listingVin(listing: Record<string, unknown>): string | null {
  const vin = listing.vin;
  if (typeof vin !== 'string') return null;
  const trimmed = vin.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

function mentionsVin(value: string, vin: string | null): boolean {
  if (vin && value.toUpperCase().includes(vin)) return true;
  const compact = value.replace(/[\s-]/g, '');
  return VIN_TOKEN.test(compact);
}

function plainLabel(value: unknown, max: number, vin: string | null): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > max) return null;
  if (/[<>]/.test(cleaned)) return null;
  if (EMAIL_PATTERN.test(cleaned) || PHONE_PATTERN.test(cleaned) || URL_PATTERN.test(cleaned)) return null;
  if (!LABEL_PATTERN.test(cleaned)) return null;
  if (mentionsVin(cleaned, vin)) return null;
  return cleaned;
}

function placeName(value: unknown, vin: string | null): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || !PLACE_PATTERN.test(cleaned)) return null;
  if (EMAIL_PATTERN.test(cleaned) || PHONE_PATTERN.test(cleaned) || URL_PATTERN.test(cleaned)) return null;
  if (mentionsVin(cleaned, vin)) return null;
  return cleaned;
}

function modelYear(value: unknown): string | null {
  let year: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) year = value;
  else if (typeof value === 'string' && /^\d{4}$/.test(value.trim())) year = Number(value);
  if (year == null || !Number.isInteger(year) || year < 1900 || year > 2100) return null;
  return String(year);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function priceLabel(value: unknown): string | null {
  const price = finiteNumber(value);
  if (price == null || price < 1 || price > 2_000_000) return null;
  return priceFormat.format(Math.round(price));
}

function mileageLabel(listing: Record<string, unknown>): string | null {
  const miles = finiteNumber(listing.miles ?? listing.mileage);
  if (miles == null || miles < 0 || miles > 1_000_000) return null;
  return `${milesFormat.format(Math.round(miles))} mi`;
}

function isIpHost(hostname: string): boolean {
  if (hostname.includes(':')) return true;
  const parts = hostname.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part));
}

function urlMentionsVin(url: URL, raw: string, vin: string | null): boolean {
  const parts = [raw, url.pathname, url.search, url.hash];
  try {
    parts.push(decodeURIComponent(url.pathname + url.search + url.hash));
  } catch {
    // A broken escape is still checked as the raw string.
  }
  if (vin) {
    const upper = vin.toUpperCase();
    if (parts.some((part) => part.toUpperCase().includes(upper))) return true;
  }
  const segments = [...url.pathname.split('/'), ...url.searchParams.values()];
  return segments.some((segment) => VIN_TOKEN.test(segment));
}

/** Absolute https photo, or null. http, credentials, secrets, and VIN paths are dropped. */
export function verifiedHttpsPhotoUrl(raw: unknown, vin?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u0020"'<>\\]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;
  if (isIpHost(host) && isPrivateAddress(host)) return null;
  if (urlMentionsVin(parsed, trimmed, vin ?? null)) return null;

  const client = toClientPhotoUrl(trimmed);
  if (!client || !client.startsWith('https://')) return null;
  let out: URL;
  try {
    out = new URL(client);
  } catch {
    return null;
  }
  if (out.protocol !== 'https:' || out.username || out.password) return null;
  if (urlMentionsVin(out, client, vin ?? null)) return null;
  return client;
}

function photoField(value: unknown): unknown[] {
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (!Array.isArray(value)) return [];
  return value;
}

function firstPhoto(candidates: unknown[], vin: string | null): string | null {
  for (const candidate of candidates) {
    const photo = verifiedHttpsPhotoUrl(candidate, vin);
    if (photo) return photo;
  }
  return null;
}

function thumbnailUrl(media: Record<string, unknown> | null): unknown {
  const thumbnail = media?.thumbnail;
  if (typeof thumbnail === 'string') return thumbnail;
  return record(thumbnail)?.url;
}

function sharePhotoUrl(listing: Record<string, unknown>, vin: string | null): string | null {
  const media = record(listing.media);
  const dealer = firstPhoto(photoField(media?.photo_links), vin);
  if (dealer) return dealer;
  const cached = firstPhoto(photoField(media?.photo_links_cached), vin);
  if (cached) return cached;
  return firstPhoto([
    media?.primary_photo_url,
    media?.photo_url,
    listing.photo_url,
    thumbnailUrl(media),
  ], vin);
}

function locationLabel(city: string | null, state: string | null): string | null {
  if (city && state) return `${city}, ${state}`;
  return city ?? state;
}

function listingDescription(title: string, price: string | null, location: string | null): string {
  let text = `${title} on Drevvy.`;
  if (price && location) text += ` Asking price ${price} in ${location}.`;
  else if (price) text += ` Asking price ${price}.`;
  else if (location) text += ` In ${location}.`;
  return text.slice(0, 300);
}

/** Allowlisted year, make, model, trim, price, mileage, city, and state. */
export function shareViewFromListing(listing: Record<string, unknown>): PublicShareListing | null {
  const vin = listingVin(listing);
  const build = record(listing.build);
  const dealer = record(listing.dealer);
  const year = modelYear(build?.year ?? listing.year);
  const make = plainLabel(build?.make ?? listing.make, 40, vin);
  const model = plainLabel(build?.model ?? listing.model, 60, vin);
  const trim = plainLabel(build?.trim ?? listing.trim, 60, vin);
  if (!make && !model) return null;

  const title = [year, make, model, trim].filter((part): part is string => !!part).join(' ').slice(0, 120).trim();
  if (!title || mentionsVin(title, vin)) return null;

  const price = priceLabel(listing.price);
  const mileage = mileageLabel(listing);
  const location = locationLabel(
    placeName(dealer?.city ?? listing.city, vin),
    placeName(dealer?.state ?? listing.state, vin),
  );
  const photoUrl = sharePhotoUrl(listing, vin);
  return {
    status: 'available',
    title,
    description: listingDescription(title, price, location),
    priceLabel: price,
    mileageLabel: mileage,
    locationLabel: location,
    photoUrl,
  };
}

export function sharePageMetadata(listingId: string, view: PublicShareView): Metadata {
  const url = sharePageUrl(listingId);
  const photo = view.status === 'available' ? view.photoUrl : null;
  const images = photo ? [{ url: photo, alt: view.title }] : undefined;
  return {
    title: view.status === 'available' ? view.title : { absolute: view.title },
    description: view.description,
    alternates: { canonical: url },
    openGraph: {
      title: view.title,
      description: view.description,
      url,
      type: 'website',
      siteName: 'Drevvy',
      ...(images ? { images } : {}),
    },
    twitter: {
      card: photo ? 'summary_large_image' : 'summary',
      title: view.title,
      description: view.description,
      ...(photo ? { images: [photo] } : {}),
    },
    robots: { index: false, follow: false },
  };
}

export function shareListingLimitWindows(
  ip: string,
  limits: { global: number; ip: number } = {
    global: SHARE_LISTING_GLOBAL_PER_DAY,
    ip: SHARE_LISTING_IP_PER_DAY,
  },
): { bucket: string; windowMs: number; limit: number }[] {
  const hashed = createHash('sha256').update(rateLimitIpKey(ip)).digest('hex');
  return [
    { bucket: `mc:car:vdp:ip:${hashed}:d`, windowMs: DISCOVER_DAY_MS, limit: limits.ip },
    { bucket: 'mc:car:vdp:g:d', windowMs: DISCOVER_DAY_MS, limit: limits.global },
  ];
}

type ShareLimitScope = {
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
  limits?: { global: number; ip: number };
};

const shareLimitScope = new AsyncLocalStorage<ShareLimitScope>();

/** Tests inject a store and smaller windows. The page does not set this. */
export function withShareListingLimit<T>(scope: ShareLimitScope, run: () => Promise<T>): Promise<T> {
  return shareLimitScope.run(scope, run);
}

async function enforceShareListingCap(ip: string): Promise<void> {
  const scope = shareLimitScope.getStore();
  const limits = {
    global: scope?.limits?.global ?? SHARE_LISTING_GLOBAL_PER_DAY,
    ip: scope?.limits?.ip ?? SHARE_LISTING_IP_PER_DAY,
  };
  try {
    const blocked = await takeDurableLimits({
      windows: shareListingLimitWindows(ip, limits),
      nowMs: scope?.nowMs ?? Date.now(),
      store: scope?.store,
      env: scope?.env,
    });
    if (blocked) throw new ListingCarRateLimited();
  } catch (error) {
    if (error instanceof ListingCarRateLimited) throw error;
    throw new ListingCarLimitUnavailable();
  }
}

function shareLogId(listingId: string): string {
  return createHash('sha256').update(listingId).digest('hex').slice(0, 12);
}

function shareFailureReason(error: unknown): string {
  if (error instanceof McpQuotaError) return 'quota';
  if (error instanceof McpRateLimitError) return 'rate_limit';
  if (error instanceof ListingCarRateLimited) return 'capped';
  if (error instanceof ListingCarLimitUnavailable) return 'cap_unavailable';
  if (error instanceof MarketCheckUpstreamError) {
    return /timed out/i.test(error.message) ? 'timeout' : 'upstream';
  }
  return 'error';
}

async function loadPublicShareListingOnce(listingId: string, ip: string): Promise<PublicShareView> {
  try {
    await enforceShareListingCap(ip);
    const listing = await fetchMarketCheckListing(listingId);
    if (!listing) return unavailableView();
    return shareViewFromListing(listing) ?? unavailableView();
  } catch (error) {
    console.error(JSON.stringify({
      event: 'vdp_share_unavailable',
      id: shareLogId(listingId),
      reason: shareFailureReason(error),
    }));
    return unavailableView();
  }
}

const fallbackLoads = new Map<string, Promise<PublicShareView>>();

export function resetShareListingCacheForTests(): void {
  fallbackLoads.clear();
}

function fallbackShareLoadCache(
  fn: (listingId: string, ip: string) => Promise<PublicShareView>,
): (listingId: string, ip: string) => Promise<PublicShareView> {
  return (listingId, ip) => {
    const key = `${ip}\n${listingId}`;
    const existing = fallbackLoads.get(key);
    if (existing) return existing;
    const pending = fn(listingId, ip);
    fallbackLoads.set(key, pending);
    return pending;
  };
}

/**
 * Next's server React provides `cache` and dedupes generateMetadata with the
 * page for one request. The npm React 18 build used by unit tests does not
 * export it, so those runs keep the same promise until the test resets it.
 */
const reactCache = (React as {
  cache?: (
    fn: (listingId: string, ip: string) => Promise<PublicShareView>,
  ) => (listingId: string, ip: string) => Promise<PublicShareView>;
}).cache;

export const loadPublicShareListing = (reactCache ?? fallbackShareLoadCache)(loadPublicShareListingOnce);
