begin;

alter table public.members
  add column if not exists is_external_borrower boolean not null default false;

create or replace function public.admin_add_external_borrower(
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
  v_borrower_code text;
  v_borrower_number integer;
  v_borrower_id uuid;
  v_revision bigint;
begin
  if auth.uid() is null
     or coalesce(public.current_app_role(), '') <> 'admin' then
    raise exception 'Only administrators can add external borrowers.'
      using errcode = '42501';
  end if;

  if nullif(trim(p_full_name), '') is null
     or nullif(trim(p_phone), '') is null then
    raise exception 'Borrower name and phone number are required.'
      using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('external-borrower-code-sequence'));

  select coalesce(max(substring(m.member_code from 4)::integer), 0) + 1
  into v_borrower_number
  from public.members m
  where m.is_external_borrower
    and m.member_code ~ '^EXT[0-9]{3}$';

  if v_borrower_number > 999 then
    raise exception 'The three-digit External Borrower ID range is exhausted.'
      using errcode = '22023';
  end if;

  v_borrower_code := 'EXT' || lpad(v_borrower_number::text, 3, '0');

  insert into public.members (
    id, member_code, full_name, phone, photo_url, is_active,
    is_external_borrower
  )
  values (
    gen_random_uuid(),
    v_borrower_code,
    trim(p_full_name),
    trim(p_phone),
    nullif(trim(coalesce(p_photo_url, '')), ''),
    true,
    true
  )
  returning id into v_borrower_id;

  update public.community_sync_state
  set revision = revision + 1,
      updated_at = now()
  where id = 1
  returning revision into v_revision;

  if not found then
    raise exception 'Community sync state is unavailable.';
  end if;

  return jsonb_build_object(
    'borrower', jsonb_build_object(
      'id', v_borrower_code,
      'name', trim(p_full_name),
      'phone', trim(p_phone),
      'photo', coalesce(nullif(trim(coalesce(p_photo_url, '')), ''), '')
    ),
    'revision', v_revision
  );
end;
$$;

revoke all on function public.admin_add_external_borrower(text, text, text)
  from public, anon;
grant execute on function public.admin_add_external_borrower(text, text, text)
  to authenticated;

create or replace function public.reject_external_borrower_savings_payment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.payment_type = 'regular'
     and exists (
       select 1
       from public.members m
       where m.id = new.member_id
         and m.is_external_borrower
     ) then
    raise exception 'External borrowers cannot make regular savings payments.'
      using errcode = '22023';
  end if;

  return new;
end;
$$;

revoke all on function public.reject_external_borrower_savings_payment()
  from public, anon, authenticated;

drop trigger if exists community_payments_reject_external_savings
  on public.community_app_payments;
create trigger community_payments_reject_external_savings
  before insert or update of member_id, payment_type
  on public.community_app_payments
  for each row
  execute function public.reject_external_borrower_savings_payment();

create or replace function public.reject_external_borrower_monthly_savings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.members m
    where m.id = new.member_id
      and m.is_external_borrower
  ) then
    raise exception 'External borrowers cannot be added to monthly savings.'
      using errcode = '22023';
  end if;

  return new;
end;
$$;

revoke all on function public.reject_external_borrower_monthly_savings()
  from public, anon, authenticated;

drop trigger if exists monthly_savings_reject_external_borrowers
  on public.monthly_savings;
create trigger monthly_savings_reject_external_borrowers
  before insert or update of member_id
  on public.monthly_savings
  for each row
  execute function public.reject_external_borrower_monthly_savings();

commit;

notify pgrst, 'reload schema';
