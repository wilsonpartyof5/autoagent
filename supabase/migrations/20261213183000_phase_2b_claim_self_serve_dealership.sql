-- Phase 2B: one transactional self-serve claim.
-- Advisory lock + row lock, then a single owner insert. A unique violation
-- or a second caller is a denial, never a second owner.
-- Prod already has a rooftop with two owners, so this file does not add a
-- unique index on (dealership_id) where role = 'owner'.
-- Do not apply this from app code.

create or replace function public.claim_self_serve_dealership(
  p_user_id uuid,
  p_website_root text,
  p_canonical_url text,
  p_name text,
  p_ip_hash text,
  p_match text,
  p_dealership_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_root text;
  v_id uuid;
  v_host text;
  v_row public.dealerships%rowtype;
  v_members integer;
  v_already_owner boolean;
  v_new boolean := false;
  v_updated integer;
begin
  v_root := lower(btrim(coalesce(p_website_root, '')));
  if p_user_id is null
     or v_root !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
     or lower(btrim(coalesce(p_canonical_url, ''))) is distinct from ('https://' || v_root)
     or p_match not in ('website', 'alias')
     or char_length(btrim(coalesce(p_name, ''))) < 2
     or char_length(coalesce(p_name, '')) > 120
  then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;

  perform pg_advisory_xact_lock(hashtext(v_root)::bigint);

  if p_dealership_id is not null then
    select *
      into v_row
      from public.dealerships
     where id = p_dealership_id
     for update;
    if not found then
      return jsonb_build_object('ok', false, 'error', 'claimed');
    end if;
    v_host := lower(regexp_replace(coalesce(v_row.marketcheck_website_url, ''), '^https?://([^/:?#]+).*$', '\1'));
    v_host := regexp_replace(v_host, '^www\.', '');
    if v_row.is_qa
       or coalesce(v_row.onboard_source, '') = 'qa'
       or not (v_host = v_root or right(v_host, char_length(v_root) + 1) = '.' || v_root)
    then
      insert into public.security_events (
        event_type, actor_user_id, actor_role, dealership_id, target_type, target_id, ip_hash, metadata
      ) values (
        'dealer_self_serve_onboarding_denied',
        p_user_id,
        'owner',
        v_row.id,
        'dealership',
        v_row.id::text,
        p_ip_hash,
        jsonb_build_object('reason', 'claimed', 'onboard_source', 'self_serve', 'is_qa', false, 'match', p_match)
      );
      return jsonb_build_object('ok', false, 'error', 'claimed');
    end if;
    v_id := v_row.id;
  else
    select *
      into v_row
      from public.dealerships
     where lower(marketcheck_website_url) = 'https://' || v_root
       and is_qa = false
       and coalesce(onboard_source, '') <> 'qa'
     order by id
     limit 1
     for update;
    if found then
      v_id := v_row.id;
    else
      begin
        insert into public.dealerships (
          name, marketcheck_website_url, onboard_source, is_qa, created_by
        ) values (
          btrim(p_name), 'https://' || v_root, 'self_serve', false, p_user_id
        )
        returning id into v_id;
        v_new := true;
      exception
        when unique_violation then
          insert into public.security_events (
            event_type, actor_user_id, actor_role, dealership_id, target_type, target_id, ip_hash, metadata
          ) values (
            'dealer_self_serve_onboarding_denied',
            p_user_id,
            'owner',
            null,
            null,
            null,
            p_ip_hash,
            jsonb_build_object('reason', 'claimed', 'onboard_source', 'self_serve', 'is_qa', false, 'match', p_match)
          );
          return jsonb_build_object('ok', false, 'error', 'claimed');
      end;
    end if;
  end if;

  if not v_new then
    select count(*)::integer,
           coalesce(bool_or(
             user_id = p_user_id and lower(btrim(coalesce(role, ''))) = 'owner'
           ), false)
      into v_members, v_already_owner
      from public.user_dealerships
     where dealership_id = v_id;

    if v_already_owner then
      insert into public.security_events (
        event_type, actor_user_id, actor_role, dealership_id, target_type, target_id, ip_hash, metadata
      ) values (
        'dealer_self_serve_onboarding',
        p_user_id,
        'owner',
        v_id,
        'dealership',
        v_id::text,
        p_ip_hash,
        jsonb_build_object('onboard_source', 'self_serve', 'is_qa', false, 'match', p_match, 'reentry', true)
      );
      return jsonb_build_object('ok', true, 'dealership_id', v_id);
    end if;

    if v_members > 0 then
      insert into public.security_events (
        event_type, actor_user_id, actor_role, dealership_id, target_type, target_id, ip_hash, metadata
      ) values (
        'dealer_self_serve_onboarding_denied',
        p_user_id,
        'owner',
        v_id,
        'dealership',
        v_id::text,
        p_ip_hash,
        jsonb_build_object('reason', 'claimed', 'onboard_source', 'self_serve', 'is_qa', false, 'match', p_match)
      );
      return jsonb_build_object('ok', false, 'error', 'claimed');
    end if;

    update public.dealerships
       set onboard_source = 'self_serve',
           is_qa = false,
           created_by = coalesce(created_by, p_user_id),
           updated_at = now()
     where id = v_id
       and is_qa = false
       and coalesce(onboard_source, '') <> 'qa';
    get diagnostics v_updated = row_count;
    if v_updated = 0 then
      return jsonb_build_object('ok', false, 'error', 'claimed');
    end if;
  end if;

  begin
    insert into public.user_dealerships (user_id, dealership_id, role)
    values (p_user_id, v_id, 'owner');
  exception
    when unique_violation then
      insert into public.security_events (
        event_type, actor_user_id, actor_role, dealership_id, target_type, target_id, ip_hash, metadata
      ) values (
        'dealer_self_serve_onboarding_denied',
        p_user_id,
        'owner',
        v_id,
        'dealership',
        v_id::text,
        p_ip_hash,
        jsonb_build_object('reason', 'claimed', 'onboard_source', 'self_serve', 'is_qa', false, 'match', p_match)
      );
      return jsonb_build_object('ok', false, 'error', 'claimed');
  end;

  insert into public.security_events (
    event_type, actor_user_id, actor_role, dealership_id, target_type, target_id, ip_hash, metadata
  ) values (
    'dealer_self_serve_onboarding',
    p_user_id,
    'owner',
    v_id,
    'dealership',
    v_id::text,
    p_ip_hash,
    jsonb_build_object('onboard_source', 'self_serve', 'is_qa', false, 'match', p_match)
  );

  return jsonb_build_object('ok', true, 'dealership_id', v_id);
end;
$fn$;

comment on function public.claim_self_serve_dealership(uuid, text, text, text, text, text, uuid) is
  'Atomically claim one self-serve rooftop as owner. A second caller or unique violation is denied. Does not promote an existing membership and does not add a unique owner index.';

revoke all on function public.claim_self_serve_dealership(uuid, text, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.claim_self_serve_dealership(uuid, text, text, text, text, text, uuid) to service_role;
