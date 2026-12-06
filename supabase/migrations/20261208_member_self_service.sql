begin;

create table if not exists public.member_registration_invites (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members(id),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  issued_by uuid not null references auth.users(id),
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  redeemed_by uuid references auth.users(id),
  revoked_at timestamptz,
  check (expires_at > issued_at)
);

create index if not exists member_registration_invites_member_idx
  on public.member_registration_invites (member_id)
  where redeemed_at is null and revoked_at is null;

alter table public.member_registration_invites enable row level security;
revoke all on public.member_registration_invites from public, anon, authenticated;
grant all on public.member_registration_invites to service_role;

create table if not exists public.member_password_reset_audit (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid not null references auth.users(id),
  member_id uuid not null references public.members(id),
  auth_user_id uuid not null references auth.users(id),
  action_at timestamptz not null default now(),
  completed_at timestamptz,
  outcome text not null default 'initiated'
    check (outcome in ('initiated', 'completed', 'failed'))
);

alter table public.member_password_reset_audit enable row level security;
revoke all on public.member_password_reset_audit from public, anon, authenticated;
grant all on public.member_password_reset_audit to service_role;

create or replace function public.issue_member_registration_invite(
  p_member_code text,
  p_token_hash text,
  p_admin_user_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member_id uuid;
  v_invite_id uuid;
  v_expires_at timestamptz := now() + interval '24 hours';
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
    raise exception 'Invalid invitation parameters.';
  end if;

  select m.id into v_member_id
  from public.members m
  where upper(m.member_code) = upper(trim(p_member_code))
    and coalesce(m.is_active, true)
  for update;

  if v_member_id is null or exists (
    select 1
    from public.user_profiles p
    where p.member_id = v_member_id
  ) then
    raise exception 'Member is unavailable for registration.';
  end if;

  update public.member_registration_invites i
  set revoked_at = now()
  where i.member_id = v_member_id
    and i.redeemed_at is null
    and i.revoked_at is null;

  insert into public.member_registration_invites (
    member_id, token_hash, issued_by, expires_at
  )
  values (
    v_member_id, p_token_hash, p_admin_user_id, v_expires_at
  )
  returning id into v_invite_id;

  return v_invite_id;
end;
$$;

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
    where public.user_profiles.role = 'member'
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

create or replace function public.get_current_member_identity()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'member_id', m.id,
    'member_code', m.member_code,
    'full_name', m.full_name
  )
  from public.user_profiles p
  join public.members m on m.id = p.member_id
  join public.member_assignments a
    on a.user_id = p.id and a.member_id = m.id
  where p.id = auth.uid()
    and p.role = 'member'
  limit 1;
$$;

create or replace function public.load_community_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := public.current_app_role();
  v_member_id uuid;
  result jsonb;
begin
  if v_role = 'member' then
    select p.member_id into v_member_id
    from public.user_profiles p
    join public.member_assignments a
      on a.user_id = p.id and a.member_id = p.member_id
    where p.id = auth.uid()
      and p.role = 'member'
    limit 1;

    if v_member_id is null then
      raise exception 'Member assignment is missing.'
        using errcode = '42501';
    end if;
  elsif coalesce(v_role, '') not in ('admin', 'treasurer') then
    raise exception 'Community data access is not allowed.'
      using errcode = '42501';
  end if;

  select jsonb_build_object(
    'members',
    coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', m.member_code,
          'name', m.full_name,
          'phone', coalesce(m.phone, ''),
          'photo', coalesce(m.photo_url, '')
        ) order by m.member_code
      )
      from public.members m
      where v_member_id is null or m.id = v_member_id
    ), '[]'::jsonb),
    'loans',
    coalesce((
      select jsonb_agg(
        l.community_data || jsonb_build_object(
          'id', l.community_legacy_id,
          'memberId', m.member_code,
          'amount', l.principal_amount,
          'rate', l.monthly_interest_rate,
          'startMonth', to_char(l.issue_date, 'FMMonth'),
          'kind', l.loan_type,
          'status', l.status,
          'createdAt', l.created_at,
          'note', coalesce(l.notes, ''),
          'guarantor', coalesce(l.community_data->>'guarantor', ''),
          'purpose', coalesce(l.community_data->>'purpose', ''),
          'dueDate', coalesce(l.community_data->>'dueDate', '')
        ) order by l.created_at, l.id
      )
      from public.loans l
      join public.members m on m.id = l.member_id
      where l.community_legacy_id is not null
        and (v_member_id is null or l.member_id = v_member_id)
    ), '[]'::jsonb),
    'transactions',
    coalesce((
      select jsonb_agg(
        p.community_data || jsonb_build_object(
          'id', p.legacy_id,
          'idempotencyKey', p.idempotency_key,
          'memberId', m.member_code,
          'loanId', l.community_legacy_id,
          'type', p.payment_type,
          'amount', p.amount,
          'date', p.transaction_date,
          'month', to_char(make_date(p.financial_year, p.month_number, 1), 'FMMonth'),
          'note', p.note,
          'status', p.status,
          'cancelledAt', p.cancelled_at,
          'ledgerLines',
          coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'key', t.community_line_key,
                'transactionType', t.transaction_type,
                'fund', t.fund,
                'fundDirection', t.fund_direction,
                'amount', t.amount
              ) order by t.community_line_key
            )
            from public.transactions t
            where t.community_payment_id = p.id
              and t.community_line_key not like 'reversal:%'
              and t.community_line_key not like 'undo:%'
          ), '[]'::jsonb)
        ) order by p.transaction_date, p.created_at, p.id
      )
      from public.community_app_payments p
      join public.members m on m.id = p.member_id
      left join public.loans l on l.id = p.loan_id
      where v_member_id is null or p.member_id = v_member_id
    ), '[]'::jsonb),
    'monthlySavings',
    coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'memberId', m.member_code,
          'monthNumber', s.month_number,
          'financialYear', s.financial_year,
          'amount', s.amount,
          'paymentDate', s.payment_date,
          'status', s.payment_status
        ) order by s.financial_year, s.month_number
      )
      from public.monthly_savings s
      join public.members m on m.id = s.member_id
      where v_member_id is null or s.member_id = v_member_id
    ), '[]'::jsonb),
    'ledgerHistory',
    coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', t.id,
          'memberId', m.member_code,
          'loanId', l.community_legacy_id,
          'transactionType', t.transaction_type,
          'fund', t.fund,
          'fundDirection', t.fund_direction,
          'amount', t.amount,
          'transactionDate', t.transaction_date,
          'monthNumber', t.month_number,
          'financialYear', t.financial_year,
          'description', t.description,
          'reversedTransactionId', t.reversed_transaction_id
        ) order by t.transaction_date, t.id
      )
      from public.transactions t
      join public.members m on m.id = t.member_id
      left join public.loans l on l.id = t.loan_id
      where v_member_id is null or t.member_id = v_member_id
    ), '[]'::jsonb),
    'syncRevision',
    coalesce((select s.revision from public.community_sync_state s where s.id = 1), 0)
  )
  into result;

  return result;
end;
$$;

drop policy if exists community_sync_state_read on public.community_sync_state;
create policy community_sync_state_read
  on public.community_sync_state for select to authenticated
  using (public.current_app_role() in ('admin', 'treasurer', 'member'));

grant select on public.community_sync_state to authenticated;
grant execute on function public.get_current_member_identity() to authenticated;
grant execute on function public.load_community_data() to authenticated;
revoke all on function public.get_current_member_identity() from public, anon;
revoke all on function public.load_community_data() from public, anon;

revoke all on function public.issue_member_registration_invite(text, text, uuid)
  from public, anon, authenticated;
revoke all on function public.register_member_account(text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.issue_member_registration_invite(text, text, uuid)
  to service_role;
grant execute on function public.register_member_account(text, text, uuid)
  to service_role;

commit;

notify pgrst, 'reload schema';
