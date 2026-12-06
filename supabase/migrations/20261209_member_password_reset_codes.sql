begin;

create table if not exists public.member_password_reset_codes (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members(id),
  auth_user_id uuid not null references auth.users(id),
  audit_id uuid not null unique references public.member_password_reset_audit(id),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  claimed_at timestamptz,
  redeemed_at timestamptz,
  status text not null default 'issued'
    check (status in ('issued', 'processing', 'redeemed', 'failed', 'revoked')),
  check (expires_at > issued_at)
);

create index if not exists member_password_reset_codes_member_status_idx
  on public.member_password_reset_codes (member_id, status);

alter table public.member_password_reset_codes enable row level security;
revoke all on public.member_password_reset_codes from public, anon, authenticated;
grant all on public.member_password_reset_codes to service_role;

create or replace function public.issue_member_password_reset_code(
  p_member_code text,
  p_token_hash text,
  p_admin_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member_id uuid;
  v_auth_user_id uuid;
  v_audit_id uuid;
  v_code_id uuid;
begin
  if not exists (
    select 1
    from public.user_profiles p
    where p.id = p_admin_user_id
      and p.role = 'admin'
  ) then
    raise exception 'Administrator authorization required.'
      using errcode = '42501';
  end if;

  if p_token_hash is null
     or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid reset-code parameters.';
  end if;

  select m.id, p.id
  into v_member_id, v_auth_user_id
  from public.members m
  join public.user_profiles p
    on p.member_id = m.id and p.role = 'member'
  join public.member_assignments a
    on a.user_id = p.id and a.member_id = m.id
  where upper(m.member_code) = upper(trim(p_member_code))
    and coalesce(m.is_active, true)
  for update of m;

  if v_member_id is null or v_auth_user_id is null then
    raise exception 'Member account is unavailable.';
  end if;

  update public.member_password_reset_codes
  set status = 'revoked'
  where member_id = v_member_id
    and status = 'issued';

  insert into public.member_password_reset_audit (
    admin_user_id, member_id, auth_user_id, outcome
  )
  values (
    p_admin_user_id, v_member_id, v_auth_user_id, 'initiated'
  )
  returning id into v_audit_id;

  insert into public.member_password_reset_codes (
    member_id, auth_user_id, audit_id, token_hash, expires_at
  )
  values (
    v_member_id,
    v_auth_user_id,
    v_audit_id,
    p_token_hash,
    now() + interval '24 hours'
  )
  returning id into v_code_id;

  return jsonb_build_object(
    'code_id', v_code_id,
    'audit_id', v_audit_id,
    'auth_user_id', v_auth_user_id
  );
end;
$$;

create or replace function public.claim_member_password_reset_code(
  p_member_code text,
  p_token_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code_id uuid;
  v_audit_id uuid;
  v_auth_user_id uuid;
begin
  select c.id, c.audit_id, c.auth_user_id
  into v_code_id, v_audit_id, v_auth_user_id
  from public.member_password_reset_codes c
  join public.members m on m.id = c.member_id
  join public.user_profiles p
    on p.id = c.auth_user_id
   and p.member_id = m.id
   and p.role = 'member'
  join public.member_assignments a
    on a.user_id = p.id and a.member_id = m.id
  where upper(m.member_code) = upper(trim(p_member_code))
    and coalesce(m.is_active, true)
    and c.token_hash = p_token_hash
    and c.status = 'issued'
    and c.expires_at > now()
  for update of c;

  if v_code_id is null then
    return null;
  end if;

  update public.member_password_reset_codes
  set status = 'processing',
      claimed_at = now()
  where id = v_code_id;

  return jsonb_build_object(
    'code_id', v_code_id,
    'audit_id', v_audit_id,
    'auth_user_id', v_auth_user_id
  );
end;
$$;

create or replace function public.complete_member_password_reset(
  p_code_id uuid,
  p_audit_id uuid,
  p_succeeded boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_outcome text;
begin
  if p_succeeded is null then
    raise exception 'Reset outcome is required.';
  end if;

  v_outcome := case when p_succeeded then 'completed' else 'failed' end;

  update public.member_password_reset_codes
  set status = case when p_succeeded then 'redeemed' else 'failed' end,
      redeemed_at = case when p_succeeded then now() else null end
  where id = p_code_id
    and audit_id = p_audit_id
    and status = 'processing';

  if not found then
    raise exception 'Reset-code claim is no longer active.';
  end if;

  update public.member_password_reset_audit
  set outcome = v_outcome,
      completed_at = now()
  where id = p_audit_id
    and outcome = 'initiated';

  if not found then
    raise exception 'Reset audit record is unavailable.';
  end if;
end;
$$;

revoke all on function public.issue_member_password_reset_code(text, text, uuid)
  from public, anon, authenticated;
revoke all on function public.claim_member_password_reset_code(text, text)
  from public, anon, authenticated;
revoke all on function public.complete_member_password_reset(uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.issue_member_password_reset_code(text, text, uuid)
  to service_role;
grant execute on function public.claim_member_password_reset_code(text, text)
  to service_role;
grant execute on function public.complete_member_password_reset(uuid, uuid, boolean)
  to service_role;

commit;

notify pgrst, 'reload schema';
