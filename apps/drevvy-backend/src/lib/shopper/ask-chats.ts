import { NextResponse } from 'next/server';

import { ShopperDealError, shopperDealErrorResponse } from './deals';
import { ShopperAuthError, requireShopperAuth } from './session';

/**
 * Ask chats saved on the shopper's account.
 * modifiedAt decides which copy wins. A newer stored row is left as it is.
 * deletedAt is a tombstone and stays in the list so another device can sync the delete.
 * Titles and message text drop emails and bearer tokens before they are stored.
 */

export const ASK_CHAT_BATCH_MAX = 30;
export const ASK_CHAT_BODY_MAX_BYTES = 1024 * 1024;
export const ASK_CHAT_MESSAGE_MAX = 80;
export const ASK_CHAT_TITLE_MAX = 200;
export const ASK_CHAT_TITLE_FALLBACK = 'New chat';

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

export interface AskChatRepository {
  list(userId: string): Promise<AskChatRow[]>;
  find(userId: string, chatId: string): Promise<AskChatRow | null>;
  save(row: AskChatRow): Promise<AskChatRow>;
}

export type AskChatDeps = {
  repo: AskChatRepository;
  now: Date;
};

export type AskChatHandlerDeps = AskChatDeps & {
  requireAuth?: (request: Request) => Promise<{ userId: string }>;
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
): Promise<{ chats: AskChatView[] }> {
  const rows = [...await deps.repo.list(userId)].sort(byModifiedDesc);
  return { chats: rows.map(toAskChatView) };
}

export async function putAskChats(
  userId: string,
  body: unknown,
  deps: AskChatDeps,
): Promise<{ chats: AskChatView[] }> {
  const incoming = readAskChatBatch(body);
  const current = await deps.repo.list(userId);
  const byId = new Map(current.map((row) => [row.chatId, row]));
  for (const chat of incoming) {
    const stored = byId.get(chat.chatId);
    if (stored && Date.parse(stored.modifiedAt) > Date.parse(chat.modifiedAt)) continue;
    const saved = await deps.repo.save({ userId, ...chat });
    byId.set(saved.chatId, saved);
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

export function readAskChatBatch(body: unknown): AskChatDraft[] {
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
  return record.chats.map(readAskChat);
}

export async function handleGetAskChats(
  request: Request,
  deps: AskChatHandlerDeps,
): Promise<NextResponse> {
  try {
    const userId = await shopperId(request, deps);
    const data = await listAskChats(userId, deps);
    return NextResponse.json({ success: true, data });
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
    const body = await readLimitedJson(request);
    const data = await putAskChats(userId, body, deps);
    return NextResponse.json({ success: true, data });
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
    const data = await deleteAskChat(userId, chatId, deps);
    return NextResponse.json({ success: true, data });
  } catch (error) {
    return askChatErrorResponse(error);
  }
}

function askChatErrorResponse(error: unknown): NextResponse {
  if (error instanceof ShopperAuthError || error instanceof ShopperDealError) {
    return shopperDealErrorResponse(error);
  }
  console.error(JSON.stringify({
    event: 'ask_chat_failed',
    message: error instanceof Error ? error.message : 'unknown',
  }));
  return NextResponse.json(
    { success: false, error: { code: 'internal_error', message: 'Drevvy could not load these chats.' } },
    { status: 500 },
  );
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

function readAskChat(value: unknown): AskChatDraft {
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
    updatedAt: parseTimestamp(record.updatedAt, 'updatedAt'),
    modifiedAt: parseTimestamp(record.modifiedAt, 'modifiedAt'),
    deletedAt: parseDeletedAt(record.deletedAt),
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

function parseDeletedAt(value: unknown): string | null {
  if (value == null || value === '') return null;
  return parseTimestamp(value, 'deletedAt');
}

function parseTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO_8601.test(value)) {
    throw new ShopperDealError(`${label} must be an ISO 8601 date.`, 400, 'invalid_request');
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new ShopperDealError(`${label} must be an ISO 8601 date.`, 400, 'invalid_request');
  }
  return new Date(parsed).toISOString();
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

function byModifiedDesc(a: AskChatRow, b: AskChatRow): number {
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
