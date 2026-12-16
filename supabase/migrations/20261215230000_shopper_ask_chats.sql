-- Recent Ask chats saved on a shopper's account.
-- updated_at is the chat activity time shown in the app.
-- modified_at is the last change, including rename and delete, and decides which copy wins.
-- deleted_at is a tombstone so another device can learn about a delete.
-- Rows are not removed when a chat is deleted.
--
-- NOT APPLIED. Do not run this against production from the ask-chats change.

create table if not exists public.shopper_ask_chats (
  user_id uuid not null references auth.users(id) on delete cascade,
  chat_id text not null check (char_length(chat_id) between 1 and 128),
  title text not null check (char_length(title) between 1 and 200),
  conversation_id text check (conversation_id is null or char_length(conversation_id) between 1 and 160),
  previous_filters jsonb check (previous_filters is null or jsonb_typeof(previous_filters) = 'object'),
  messages jsonb not null default '[]'::jsonb check (
    jsonb_typeof(messages) = 'array'
    and jsonb_array_length(messages) <= 80
  ),
  updated_at timestamptz not null,
  modified_at timestamptz not null,
  deleted_at timestamptz,
  primary key (user_id, chat_id)
);

comment on table public.shopper_ask_chats is
  'Shopper Ask chats synced across devices. A deleted chat stays as a tombstone.';

comment on column public.shopper_ask_chats.updated_at is
  'Chat activity time shown in the app.';

comment on column public.shopper_ask_chats.modified_at is
  'Last change, including rename and delete. The newer value wins a sync.';

comment on column public.shopper_ask_chats.deleted_at is
  'Set when the chat is deleted. Null while the chat is still in the list.';

create index if not exists shopper_ask_chats_user_modified_at
  on public.shopper_ask_chats (user_id, modified_at desc);

alter table public.shopper_ask_chats enable row level security;

drop policy if exists "Shoppers read own ask chats" on public.shopper_ask_chats;
create policy "Shoppers read own ask chats"
  on public.shopper_ask_chats
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Shoppers insert own ask chats" on public.shopper_ask_chats;
create policy "Shoppers insert own ask chats"
  on public.shopper_ask_chats
  for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Shoppers update own ask chats" on public.shopper_ask_chats;
create policy "Shoppers update own ask chats"
  on public.shopper_ask_chats
  for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Shoppers delete own ask chats" on public.shopper_ask_chats;
create policy "Shoppers delete own ask chats"
  on public.shopper_ask_chats
  for delete
  to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.shopper_ask_chats from public, anon;
grant select, insert, update, delete on public.shopper_ask_chats to authenticated;
grant select, insert, update, delete on public.shopper_ask_chats to service_role;
