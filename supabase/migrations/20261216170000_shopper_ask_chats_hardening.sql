-- NOT APPLIED. Do not run this file against any database from the ask-chats hardening change.
--
-- shopper_ask_chats already exists (20261215230000_shopper_ask_chats.sql).
-- This file is the follow-up. Leave it unapplied until someone applies it on purpose.
--
-- 1. Each account can hold 500 rows, including tombstones. Direct Data API inserts
--    hit the same cap. Updates of an existing (user_id, chat_id) do not.
-- 2. modified_at, updated_at, and deleted_at cannot sit in the future. A year-9999
--    client timestamp is stored as now(). Timestamps before 2024-01-01 are rejected.
-- 3. An update cannot clear deleted_at. The tombstone body stays as stored.
--    modified_at and deleted_at may move forward, and never past now().
-- 4. authenticated keeps SELECT, INSERT, UPDATE, and DELETE.
--    TRUNCATE, REFERENCES, and TRIGGER are revoked. PostgREST does not expose those three.
--
-- The API pages 100 rows at a time with a cursor, so a 1000-row PostgREST cap
-- cannot hide older chats. This trigger is what stops a direct insert from growing
-- past the account cap.

create schema if not exists private;

grant usage on schema private to authenticated, service_role;

create or replace function private.shopper_ask_chats_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  existing_count integer;
begin
  if new.modified_at > pg_catalog.now() then
    new.modified_at := pg_catalog.now();
  end if;
  if new.updated_at > pg_catalog.now() then
    new.updated_at := pg_catalog.now();
  end if;
  if new.deleted_at is not null and new.deleted_at > pg_catalog.now() then
    new.deleted_at := pg_catalog.now();
  end if;

  if new.modified_at < timestamptz '2024-01-01T00:00:00Z'
     or new.updated_at < timestamptz '2024-01-01T00:00:00Z'
     or (new.deleted_at is not null and new.deleted_at < timestamptz '2024-01-01T00:00:00Z')
  then
    raise exception 'shopper ask chat timestamp is not valid'
      using errcode = '22023';
  end if;

  if tg_op = 'UPDATE' then
    if new.user_id is distinct from old.user_id
       or new.chat_id is distinct from old.chat_id
    then
      raise exception 'shopper ask chat identity is fixed'
        using errcode = '42501';
    end if;

    if old.deleted_at is not null then
      if new.deleted_at is null then
        raise exception 'deleted shopper ask chat cannot be restored'
          using errcode = '42501';
      end if;
      -- Tombstone body stays. Timestamps may move forward, never into the future,
      -- and never back onto a year-9999 value that was already stored.
      new.title := old.title;
      new.conversation_id := old.conversation_id;
      new.previous_filters := old.previous_filters;
      new.messages := old.messages;
      new.updated_at := old.updated_at;
      if new.updated_at > pg_catalog.now() then
        new.updated_at := pg_catalog.now();
      end if;
      if old.modified_at > new.modified_at then
        new.modified_at := old.modified_at;
      end if;
      if new.modified_at > pg_catalog.now() then
        new.modified_at := pg_catalog.now();
      end if;
      if old.deleted_at > new.deleted_at then
        new.deleted_at := old.deleted_at;
      end if;
      if new.deleted_at > pg_catalog.now() then
        new.deleted_at := pg_catalog.now();
      end if;
      return new;
    end if;
  end if;

  if tg_op = 'INSERT' then
    -- Serialize cap checks for this account. A hash collision only queues
    -- two accounts together. It does not let either pass the cap.
    perform pg_catalog.pg_advisory_xact_lock(814211, pg_catalog.hashtext(new.user_id::text));
    if not exists (
      select 1
      from public.shopper_ask_chats
      where user_id = new.user_id
        and chat_id = new.chat_id
    ) then
      select count(*)::integer
      into existing_count
      from public.shopper_ask_chats
      where user_id = new.user_id;
      -- ASK_CHAT_ACCOUNT_CAP = 500
      if existing_count >= 500 then
        raise exception 'shopper ask chat cap reached'
          using errcode = '23514';
      end if;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function private.shopper_ask_chats_guard() from public, anon;
grant execute on function private.shopper_ask_chats_guard() to authenticated, service_role;

drop trigger if exists shopper_ask_chats_guard on public.shopper_ask_chats;
create trigger shopper_ask_chats_guard
  before insert or update on public.shopper_ask_chats
  for each row
  execute function private.shopper_ask_chats_guard();

create index if not exists shopper_ask_chats_user_modified_chat
  on public.shopper_ask_chats (user_id, modified_at desc, chat_id);

revoke truncate, references, trigger on public.shopper_ask_chats from authenticated;
