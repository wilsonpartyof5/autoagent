import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';

import {
  enforceAskChatLimit,
  type AskChatLimitOptions,
} from './ask-chat-rate-limit';
import { ShopperDealError, shopperDealErrorResponse } from './deals';
import { ShopperAuthError, requireShopperAuth } from './session';

/**
 * Ask chats saved on the shopper's account.
 *
 * Sync rules:
 * - Client modifiedAt, updatedAt, and deletedAt are capped at server time.
 *   A year-9999 timestamp is stored as now, so it cannot outrank a later server write.
 *   Timestamps before 2024-01-01 are rejected.
 * - When comparing, a stored modifiedAt in the future counts as server time.
 *   A poisoned row does not stay newer than every later sync.
 * - A live chat is replaced when the capped incoming modifiedAt is greater than
 *   or equal to that capped stored time. An older incoming copy is ignored.
 * - A live chat becomes a tombstone the same way. DELETE stamps both times with server time.
 * - Once deletedAt is set, a later PUT cannot clear it or replace the row.
 *   A far-future client modifiedAt cannot resurrect a deleted chat.
 *   Continuing that conversation means a new chat id.
 * - Each account holds at most 500 rows, tombstones included. A new id past that
 *   cap is refused. Updating or tombstoning an existing row is still allowed.
 *
 * List:
 * - Each page has at most 100 chats, newest modifiedAt first.
 *   The same modifiedAt is ordered by chat id ascending.
 * - The response includes nextCursor and hasMore. Pass cursor back to GET for the
 *   next older page, and repeat until hasMore is false.
 * - A page asks the database for 101 rows, under PostgREST's 1000-row ceiling,
 *   so older chats are not dropped on the floor. PUT conflict checks load each
 *   chat by id, not from the page, so a chat past the first page still syncs.
 *
 * Titles and message text drop emails and bearer tokens before they are stored.
 * Responses send Cache-Control: private, no-store.
 */

export const ASK_CHAT_BATCH_MAX = 30;
export const ASK_CHAT_BODY_MAX_BYTES = 1024 * 1024;
export const ASK_CHAT_MESSAGE_MAX = 80;
export const ASK_CHAT_TITLE_MAX = 200;
export const ASK_CHAT_TITLE_FALLBACK = 'New chat';
/** Rows per account, including tombstones. Matches the unapplied guard trigger. */
export const ASK_CHAT_ACCOUNT_CAP = 500;
/** Chats returned by one list or sync response. */
export const ASK_CHAT_PAGE_DEFAULT = 100;
export const ASK_CHAT_PAGE_MAX = 100;
/** Client timestamps earlier than this are rejected. */
export const ASK_CHAT_EARLIEST_MS = Date.parse('2024-01-01T00:00:00.000Z');
const ASK_CHAT_CURSOR_MAX = 400;

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CHAT_KEYS = new Set([
  'id',
  'title',
  'conversationId',
  'previousFilters',
  'messages',
  'updatedAt',
  'modifiedAt',
  'deletedAt',
]);

export type AskChatRow = {
  userId: string;
  chatId: string;
  title: string;
  conversationId: string | null;
  previousFilters: Record<string, unknown> | null;
  messages: Record<string, unknown>[];
  updatedAt: string;
  modifiedAt: string;
  deletedAt: string | null;
};

export type AskChatView = {
  id: string;
  title: string;
  conversationId: string | null;
  previousFilters: Record<string, unknown> | null;
  messages: Record<string, unknown>[];
  updatedAt: string;
  modifiedAt: string;
  deletedAt: string | null;
};

export type AskChatPage = {
  chats: AskChatView[];
  /** Opaque cursor for the next older page. Null when this page is the last. */
  nextCursor: string | null;
  hasMore: boolean;
};

/** Newest modifiedAt first. chatId ascending breaks a tie. The cursor row itself is excluded. */
export type AskChatCursor = {
  modifiedAt: string;
  id: string;
};

/**
 * `limit` is the maximum rows to return. List passes the page size plus one
 * so a full extra row means another older page exists.
 */
export type AskChatListQuery = {
  limit: number;
  cursor: AskChatCursor | null;
};

export interface AskChatRepository {
  list(userId: string, query: AskChatListQuery): Promise<AskChatRow[]>;
  find(userId: string, chatId: string): Promise<AskChatRow | null>;
  count(userId: string): Promise<number>;
  save(row: AskChatRow): Promise<AskChatRow>;
}

export type AskChatDeps = {
  repo: AskChatRepository;
  now: Date;
};

export type AskChatHandlerDeps = AskChatDeps & {
  requireAuth?: (request: Request) => Promise<{ userId: string }>;
  limits?: AskChatLimitOptions;
};

type AskChatDraft = Omit<AskChatRow, 'userId'>;

export function askChatColumns(row: AskChatRow): {
  user_id: string;
  chat_id: string;
  title: string;
  conversation_id: string | null;
  previous_filters: Record<string, unknown> | null;
  messages: Record<string, unknown>[];
  updated_at: string;
  modified_at: string;
  deleted_at: string | null;
} {
  return {
    user_id: row.userId,
    chat_id: row.chatId,
    title: row.title,
    conversation_id: row.conversationId,
    previous_filters: row.previousFilters,
    messages: row.messages,
    updated_at: row.updatedAt,
    modified_at: row.modifiedAt,
    deleted_at: row.deletedAt,
  };
}

export function toAskChatView(row: AskChatRow): AskChatView {
  return {
    id: row.chatId,
    title: row.title,
    conversationId: row.conversationId,
    previousFilters: row.previousFilters,
    messages: row.messages,
    updatedAt: row.updatedAt,
    modifiedAt: row.modifiedAt,
    deletedAt: row.deletedAt,
  };
}

export async function listAskChats(
  userId: string,
  deps: AskChatDeps,
  page?: { limit?: number; cursor?: AskChatCursor | null },
): Promise<AskChatPage> {
  const limit = page?.limit ?? ASK_CHAT_PAGE_DEFAULT;
  assertPageLimit(limit);
  const cursor = page?.cursor ?? null;
  const rows = await deps.repo.list(userId, { limit: limit + 1, cursor });
  const visible = rows.slice(0, limit);
  const last = visible[visible.length - 1];
  const hasMore = rows.length > limit;
  return {
    chats: visible.map((row) => toAskChatView(capRowForRead(row, deps.now))),
    nextCursor: hasMore && last ? encodeAskChatCursor(last.modifiedAt, last.chatId) : null,
    hasMore,
  };
}

export async function putAskChats(
  userId: string,
  body: unknown,
  deps: AskChatDeps,
): Promise<AskChatPage> {
  const incoming = readAskChatBatch(body, deps.now);
  const storedById = new Map<string, AskChatRow | null>();
  let creates = 0;
  for (const chat of incoming) {
    if (storedById.has(chat.chatId)) continue;
    const stored = await deps.repo.find(userId, chat.chatId);
    storedById.set(chat.chatId, stored);
    if (!stored) creates += 1;
  }
  if (creates > 0) {
    const count = await deps.repo.count(userId);
    if (count + creates > ASK_CHAT_ACCOUNT_CAP) {
      throw askChatCapError();
    }
  }
  for (const chat of incoming) {
    const stored = storedById.get(chat.chatId) ?? null;
    // A tombstone stays deleted. The client timestamp is not a way to undo it,
    // including a timestamp that was capped from year 9999 down to now.
    if (stored?.deletedAt) continue;
    if (stored && effectiveModifiedMs(stored.modifiedAt, deps.now) > Date.parse(chat.modifiedAt)) {
      continue;
    }
    const saved = await deps.repo.save({ userId, ...chat });
    storedById.set(saved.chatId, saved);
  }
  return listAskChats(userId, deps);
}

export async function deleteAskChat(
  userId: string,
  chatId: string,
  deps: AskChatDeps,
): Promise<{ id: string }> {
  const id = parseChatId(chatId);
  const now = deps.now.toISOString();
  const existing = await deps.repo.find(userId, id);
  if (!existing) {
    const count = await deps.repo.count(userId);
    if (count >= ASK_CHAT_ACCOUNT_CAP) throw askChatCapError();
    await deps.repo.save({
      userId,
      chatId: id,
      title: ASK_CHAT_TITLE_FALLBACK,
      conversationId: null,
      previousFilters: null,
      messages: [],
      updatedAt: now,
      modifiedAt: now,
      deletedAt: now,
    });
  } else {
    await deps.repo.save({
      ...existing,
      modifiedAt: now,
      deletedAt: now,
    });
  }
  return { id };
}

export function readAskChatBatch(body: unknown, now: Date): AskChatDraft[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'chats') throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
  if (!Array.isArray(record.chats)) {
    throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
  if (record.chats.length > ASK_CHAT_BATCH_MAX) {
    throw new ShopperDealError('Send at most 30 chats.', 400, 'too_many_chats');
  }
  return record.chats.map((chat) => readAskChat(chat, now));
}

export async function handleGetAskChats(
  request: Request,
  deps: AskChatHandlerDeps,
): Promise<NextResponse> {
  try {
    const userId = await shopperId(request, deps);
    await enforceAskChatLimit({ userId, kind: 'read', ...limitOptions(deps) });
    const page = readAskChatPage(request);
    const data = await listAskChats(userId, deps, page);
    return askChatJson({ success: true, data });
  } catch (error) {
    return askChatErrorResponse(error);
  }
}

export async function handlePutAskChats(
  request: Request,
  deps: AskChatHandlerDeps,
): Promise<NextResponse> {
  try {
    const userId = await shopperId(request, deps);
    await enforceAskChatLimit({ userId, kind: 'write', ...limitOptions(deps) });
    const body = await readLimitedJson(request);
    const data = await putAskChats(userId, body, deps);
    return askChatJson({ success: true, data });
  } catch (error) {
    return askChatErrorResponse(error);
  }
}

export async function handleDeleteAskChat(
  request: Request,
  chatId: string,
  deps: AskChatHandlerDeps,
): Promise<NextResponse> {
  try {
    const userId = await shopperId(request, deps);
    await enforceAskChatLimit({ userId, kind: 'delete', ...limitOptions(deps) });
    const data = await deleteAskChat(userId, chatId, deps);
    return askChatJson({ success: true, data });
  } catch (error) {
    return askChatErrorResponse(error);
  }
}

function askChatJson(body: unknown, status = 200): NextResponse {
  return privateNoStore(NextResponse.json(body, { status }));
}

function askChatErrorResponse(error: unknown): NextResponse {
  if (error instanceof ShopperAuthError || error instanceof ShopperDealError) {
    return privateNoStore(shopperDealErrorResponse(error));
  }
  console.error(JSON.stringify({
    event: 'ask_chat_failed',
    message: error instanceof Error ? error.message : 'unknown',
  }));
  return askChatJson(
    { success: false, error: { code: 'internal_error', message: 'Drevvy could not load these chats.' } },
    500,
  );
}

function limitOptions(deps: AskChatHandlerDeps): AskChatLimitOptions {
  return {
    nowMs: deps.limits?.nowMs ?? deps.now.getTime(),
    store: deps.limits?.store,
    env: deps.limits?.env,
  };
}

async function shopperId(request: Request, deps: AskChatHandlerDeps): Promise<string> {
  const requireAuth = deps.requireAuth ?? requireShopperAuth;
  const session = await requireAuth(request);
  return session.userId;
}

async function readLimitedJson(request: Request): Promise<unknown> {
  const declared = request.headers.get('content-length');
  if (declared != null) {
    if (!/^\d{1,10}$/.test(declared)) {
      throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
    }
    assertAskChatBodyBytes(Number(declared));
  }
  const bytes = await request.arrayBuffer();
  assertAskChatBodyBytes(bytes.byteLength);
  if (bytes.byteLength === 0) {
    throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
}

export function assertAskChatBodyBytes(byteLength: number): void {
  if (byteLength > ASK_CHAT_BODY_MAX_BYTES) {
    throw new ShopperDealError('Send a smaller chat list.', 413, 'payload_too_large');
  }
}

function readAskChat(value: unknown, now: Date): AskChatDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CHAT_KEYS.has(key)) throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
  if (typeof record.id !== 'string') {
    throw new ShopperDealError('Chat id is not valid.', 400, 'invalid_chat');
  }
  if (typeof record.title !== 'string') {
    throw new ShopperDealError('Chat title is required.', 400, 'invalid_request');
  }
  const title = storedTitle(record.title);
  if ([...title].length > ASK_CHAT_TITLE_MAX) {
    throw new ShopperDealError('Chat title is too long.', 400, 'invalid_request');
  }
  return {
    chatId: parseChatId(record.id),
    title,
    conversationId: parseConversationId(record.conversationId),
    previousFilters: parseFilters(record.previousFilters),
    messages: parseMessages(record.messages),
    updatedAt: parseTimestamp(record.updatedAt, 'updatedAt', now),
    modifiedAt: parseTimestamp(record.modifiedAt, 'modifiedAt', now),
    deletedAt: parseDeletedAt(record.deletedAt, now),
  };
}

export function parseChatId(value: string): string {
  let id = value;
  try {
    id = decodeURIComponent(value);
  } catch {
    throw new ShopperDealError('Chat id is not valid.', 400, 'invalid_chat');
  }
  id = id.trim();
  if (!CHAT_ID.test(id)) {
    throw new ShopperDealError('Chat id is not valid.', 400, 'invalid_chat');
  }
  return id;
}

function parseConversationId(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ShopperDealError('Conversation id is not valid.', 400, 'invalid_request');
  }
  const id = value.trim();
  if (!id) return null;
  if (id.length > 160 || /[\u0000-\u001F\u007F]/.test(id)) {
    throw new ShopperDealError('Conversation id is not valid.', 400, 'invalid_request');
  }
  return id;
}

function parseFilters(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (!isPlainObject(value)) {
    throw new ShopperDealError('Previous filters must be an object.', 400, 'invalid_request');
  }
  const cloned = cloneJson(value);
  if (!isPlainObject(cloned)) {
    throw new ShopperDealError('Previous filters must be an object.', 400, 'invalid_request');
  }
  return cloned;
}

function parseMessages(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new ShopperDealError('Messages must be an array.', 400, 'invalid_messages');
  }
  const messages: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw new ShopperDealError('Messages must be an array.', 400, 'invalid_messages');
    }
    messages.push(item);
  }
  return messages.slice(-ASK_CHAT_MESSAGE_MAX).map(stripMessage);
}

function parseDeletedAt(value: unknown, now: Date): string | null {
  if (value == null || value === '') return null;
  return parseTimestamp(value, 'deletedAt', now);
}

function parseTimestamp(value: unknown, label: string, now: Date): string {
  if (typeof value !== 'string' || !ISO_8601.test(value)) {
    throw new ShopperDealError(`${label} must be an ISO 8601 date.`, 400, 'invalid_request');
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < ASK_CHAT_EARLIEST_MS) {
    throw new ShopperDealError(`${label} is not a valid date.`, 400, 'invalid_request');
  }
  return new Date(Math.min(parsed, now.getTime())).toISOString();
}

function stripMessage(value: Record<string, unknown>): Record<string, unknown> {
  const message = cloneJson(value);
  if (!isPlainObject(message)) {
    throw new ShopperDealError('Messages must be an array.', 400, 'invalid_messages');
  }
  if (typeof message.text === 'string') message.text = storedMessageText(message.text);
  if (isPlainObject(message.failure) && typeof message.failure.message === 'string') {
    message.failure = {
      ...message.failure,
      message: storedMessageText(message.failure.message),
    };
  }
  return message;
}

/** Drawer title. Emails are removed. A bearer token replaces the whole title. */
function storedTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return ASK_CHAT_TITLE_FALLBACK;
  const text = collapsedWhitespace(removingEmails(trimmed));
  if (!text || /bearer\s+\S+/i.test(text)) return ASK_CHAT_TITLE_FALLBACK;
  return text;
}

/** Message text. Line breaks stay. Emails and bearer tokens are removed. */
function storedMessageText(raw: string): string {
  const withoutToken = removingBearerTokens(raw.trim());
  return collapsedHorizontalWhitespace(removingEmails(withoutToken));
}

function removingEmails(text: string): string {
  return text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi, '');
}

function removingBearerTokens(text: string): string {
  return text.replace(/bearer\s+\S+/gi, '');
}

function collapsedWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function collapsedHorizontalWhitespace(text: string): string {
  return text.replace(/[^\S\r\n]+/g, ' ').trim();
}

function assertPageLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > ASK_CHAT_PAGE_MAX) {
    throw new ShopperDealError('Chat page size is not valid.', 400, 'invalid_request');
  }
}

function askChatCapError(): ShopperDealError {
  return new ShopperDealError(
    'This account already has the maximum number of chats.',
    409,
    'ask_chat_cap',
  );
}

function capRowForRead(row: AskChatRow, now: Date): AskChatRow {
  return {
    ...row,
    updatedAt: capIsoToNow(row.updatedAt, now),
    modifiedAt: capIsoToNow(row.modifiedAt, now),
    deletedAt: row.deletedAt ? capIsoToNow(row.deletedAt, now) : null,
  };
}

function capIsoToNow(iso: string, now: Date): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || parsed <= now.getTime()) return iso;
  return now.toISOString();
}

/** A stored future timestamp counts as now, so year 9999 cannot stay ahead of a current sync. */
function effectiveModifiedMs(iso: string, now: Date): number {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return Number.NEGATIVE_INFINITY;
  return Math.min(parsed, now.getTime());
}

export function readAskChatPage(request: Request): { limit: number; cursor: AskChatCursor | null } {
  const url = new URL(request.url);
  return {
    limit: parseAskChatLimit(url.searchParams.get('limit')),
    cursor: parseAskChatCursor(url.searchParams.get('cursor')),
  };
}

function parseAskChatLimit(value: string | null): number {
  if (value == null || value === '') return ASK_CHAT_PAGE_DEFAULT;
  if (!/^\d{1,4}$/.test(value)) {
    throw new ShopperDealError('Chat page size is not valid.', 400, 'invalid_request');
  }
  const limit = Number(value);
  assertPageLimit(limit);
  return limit;
}

export function encodeAskChatCursor(modifiedAt: string, id: string): string {
  const canonicalModifiedAt = canonicalAskChatTimestamp(modifiedAt);
  if (!canonicalModifiedAt) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  return Buffer.from(
    JSON.stringify({ modifiedAt: canonicalModifiedAt, id: parseChatId(id) }),
    'utf8',
  ).toString('base64url');
}

export function parseAskChatCursor(raw: string | null): AskChatCursor | null {
  if (raw == null) return null;
  if (raw.length === 0 || raw.length > ASK_CHAT_CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const json = Buffer.from(raw, 'base64url').toString('utf8');
  if (Buffer.from(json, 'utf8').toString('base64url') !== raw) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  if (!isPlainObject(parsed)) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || typeof parsed.modifiedAt !== 'string' || typeof parsed.id !== 'string') {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const modifiedAt = canonicalAskChatTimestamp(parsed.modifiedAt);
  if (!modifiedAt || modifiedAt !== parsed.modifiedAt) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  let id: string;
  try {
    id = parseChatId(parsed.id);
  } catch {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  if (id !== parsed.id) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  return { modifiedAt, id };
}

/**
 * Rows that sort after the cursor in modifiedAt DESC, chatId ASC.
 * The cursor row itself is not included.
 */
export function isBeyondAskChatCursor(
  row: { modifiedAt: string; chatId: string },
  cursor: AskChatCursor,
): boolean {
  const rowMs = Date.parse(row.modifiedAt);
  const cursorMs = Date.parse(cursor.modifiedAt);
  if (!Number.isFinite(rowMs) || !Number.isFinite(cursorMs)) return false;
  if (rowMs < cursorMs) return true;
  if (rowMs > cursorMs) return false;
  return row.chatId > cursor.id;
}

/** PostgREST `or` filter. Same order as isBeyondAskChatCursor. */
export function askChatKeysetOrFilter(cursor: AskChatCursor): string {
  const modifiedAt = canonicalAskChatTimestamp(cursor.modifiedAt);
  if (!modifiedAt || modifiedAt !== cursor.modifiedAt) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const id = parseChatId(cursor.id);
  if (id !== cursor.id) {
    throw new ShopperDealError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const quotedTime = quoteFilterValue(modifiedAt);
  const quotedId = quoteFilterValue(id);
  return `modified_at.lt.${quotedTime},and(modified_at.eq.${quotedTime},chat_id.gt.${quotedId})`;
}

function canonicalAskChatTimestamp(value: string): string | null {
  if (!ISO_8601.test(value)) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function quoteFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function compareAskChatsNewestFirst(a: AskChatRow, b: AskChatRow): number {
  const delta = Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt);
  if (delta !== 0) return delta;
  if (a.chatId < b.chatId) return -1;
  if (a.chatId > b.chatId) return 1;
  return 0;
}

function cloneJson(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    throw new ShopperDealError('Send a chat list.', 400, 'invalid_request');
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
