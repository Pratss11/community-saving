begin;

alter table public.user_profiles
  drop constraint if exists user_profiles_role_check;

alter table public.user_profiles
  add constraint user_profiles_role_check
  check (role in ('admin', 'treasurer', 'viewer', 'member'));

create or replace function public.register_member_account(
  p_member_code text,
  p_token_hash text,
  p_auth_user_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member_id uuid;
  v_member_name text;
  v_invite_id uuid;
  v_profile_id uuid;
begin
  select m.id, m.full_name
  into v_member_id, v_member_name
  from public.members m
  where upper(m.member_code) = upper(trim(p_member_code))
    and coalesce(m.is_active, true)
  for update;

  if v_member_id is null then
    raise exception 'Invalid registration details.';
  end if;

  select i.id into v_invite_id
  from public.member_registration_invites i
  where i.member_id = v_member_id
    and i.token_hash = p_token_hash
    and i.redeemed_at is null
    and i.revoked_at is null
    and i.expires_at > now()
  for update;

  if v_invite_id is null
     or not exists (select 1 from auth.users u where u.id = p_auth_user_id)
     or exists (
       select 1
       from public.user_profiles p
       where p.member_id = v_member_id
     )
     or exists (
       select 1
       from public.member_assignments a
       where a.user_id = p_auth_user_id
     ) then
    raise exception 'Invalid registration details.';
  end if;

  insert into public.user_profiles (id, full_name, role, member_id)
  values (p_auth_user_id, v_member_name, 'member', v_member_id)
  on conflict (id) do update
    set full_name = excluded.full_name,
        role = 'member',
        member_id = excluded.member_id
    where public.user_profiles.role in ('viewer', 'member')
      and public.user_profiles.member_id is null
  returning id into v_profile_id;

  if v_profile_id is null then
    raise exception 'Invalid registration details.';
  end if;

  insert into public.member_assignments (id, user_id, member_id)
  values (gen_random_uuid(), p_auth_user_id, v_member_id)
  on conflict (user_id, member_id) do nothing;

  update public.member_registration_invites
  set redeemed_at = now(),
      redeemed_by = p_auth_user_id
  where id = v_invite_id;

  return v_member_id;
end;
$$;

revoke all on function public.register_member_account(text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.register_member_account(text, text, uuid)
  to service_role;

commit;

notify pgrst, 'reload schema';
