begin;

create unique index if not exists members_member_code_uidx
  on public.members (member_code);

create or replace function public.admin_add_community_member(
  p_full_name text,
  p_phone text,
  p_photo_url text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member_code text;
  v_member_number integer;
  v_member_id uuid;
  v_revision bigint;
begin
  if auth.uid() is null
     or coalesce(public.current_app_role(), '') <> 'admin' then
    raise exception 'Only administrators can add members.'
      using errcode = '42501';
  end if;

  if nullif(trim(p_full_name), '') is null
     or nullif(trim(p_phone), '') is null then
    raise exception 'Member name and phone number are required.'
      using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('community-member-code-sequence'));

  select coalesce(max(substring(m.member_code from 3)::integer), 40) + 1
  into v_member_number
  from public.members m
  where m.member_code ~ '^CS[0-9]{3}$';

  if v_member_number > 999 then
    raise exception 'The three-digit Member ID range is exhausted.'
      using errcode = '22023';
  end if;

  v_member_code := 'CS' || lpad(v_member_number::text, 3, '0');

  insert into public.members (
    id, member_code, full_name, phone, photo_url, is_active
  )
  values (
    gen_random_uuid(),
    v_member_code,
    trim(p_full_name),
    trim(p_phone),
    nullif(trim(coalesce(p_photo_url, '')), ''),
    true
  )
  returning id into v_member_id;

  update public.community_sync_state
  set revision = revision + 1,
      updated_at = now()
  where id = 1
  returning revision into v_revision;

  if not found then
    raise exception 'Community sync state is unavailable.';
  end if;

  return jsonb_build_object(
    'member', jsonb_build_object(
      'id', v_member_code,
      'name', trim(p_full_name),
      'phone', trim(p_phone),
      'photo', coalesce(nullif(trim(coalesce(p_photo_url, '')), ''), '')
    ),
    'revision', v_revision
  );
end;
$$;

revoke all on function public.admin_add_community_member(text, text, text)
  from public, anon;
grant execute on function public.admin_add_community_member(text, text, text)
  to authenticated;

commit;

notify pgrst, 'reload schema';
