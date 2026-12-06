begin;

-- Supabase schema/RPC setup only; legacy JSONB data is preserved, not imported.

do $$
begin
  if not exists (
    select 1
    from public.community_app_state_backups b
    join public.community_app_state s
      on s.id = b.source_id
     and s.updated_at = b.source_updated_at
     and s.data = b.data
    where b.source_id = 'main'
  ) then
    raise exception
      'Run supabase/backup_community_app_state.sql and verify it contains the current main row before migration.';
  end if;

  if not exists (
    select 1 from public.community_app_state where id = 'main'
  ) then
    raise exception 'The source community_app_state row is missing.';
  end if;
end
$$;

do $$
declare
  normalized_member_count integer;
begin
  select count(*) into normalized_member_count
  from public.members;

  if normalized_member_count <> 40 then
    raise exception
      'Member preflight failed (expected 40 normalized members, found %); no data was changed.',
      normalized_member_count;
  end if;

  if exists (
    select 1
    from generate_series(1, 40) expected(member_number)
    left join public.members m
      on m.member_code = 'CS' || lpad(expected.member_number::text, 3, '0')
    where m.id is null
  ) then
    raise exception
      'Normalized members do not contain the exact audited IDs CS001-CS040; no data was changed.';
  end if;

  if exists (select 1 from public.loans)
     or exists (select 1 from public.transactions)
     or exists (select 1 from public.monthly_savings) then
    raise exception
      'Fresh-start setup requires empty normalized financial tables; no data was changed.';
  end if;
end
$$;

create table if not exists public.community_app_payments (
  id uuid primary key,
  legacy_id text not null unique,
  idempotency_key uuid not null unique,
  member_id uuid not null references public.members(id),
  loan_id uuid references public.loans(id),
  payment_type text not null
    check (payment_type in ('regular', 'interest', 'principal', 'loan-payment')),
  amount numeric not null check (amount > 0),
  transaction_date date not null,
  month_number smallint not null check (month_number between 1 and 12),
  financial_year integer not null,
  note text not null default '',
  status text not null default 'active'
    check (status in ('active', 'cancelled')),
  status_revision integer not null default 0 check (status_revision >= 0),
  cancelled_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  community_data jsonb not null default '{}'::jsonb
);

do $$
begin
  if exists (select 1 from public.community_app_payments) then
    raise exception
      'Fresh-start setup requires an empty community_app_payments table; no data was changed.';
  end if;
end
$$;

alter table public.loans
  add column if not exists community_legacy_id text,
  add column if not exists community_data jsonb not null default '{}'::jsonb,
  add column if not exists community_status_revision integer not null default 0;

create unique index if not exists loans_community_legacy_id_uidx
  on public.loans (community_legacy_id);

alter table public.transactions
  add column if not exists community_payment_id uuid,
  add column if not exists community_line_key text,
  add column if not exists community_loan_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'transactions_community_payment_id_fkey'
      and conrelid = 'public.transactions'::regclass
  ) then
    alter table public.transactions
      add constraint transactions_community_payment_id_fkey
      foreign key (community_payment_id)
      references public.community_app_payments(id);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'transactions_community_loan_id_fkey'
      and conrelid = 'public.transactions'::regclass
  ) then
    alter table public.transactions
      add constraint transactions_community_loan_id_fkey
      foreign key (community_loan_id)
      references public.loans(id);
  end if;
end
$$;

create unique index if not exists transactions_community_payment_line_uidx
  on public.transactions (community_payment_id, community_line_key)
  where community_payment_id is not null;

create unique index if not exists transactions_community_loan_line_uidx
  on public.transactions (community_loan_id, community_line_key)
  where community_loan_id is not null;

create table if not exists public.community_sync_state (
  id integer primary key check (id = 1),
  revision bigint not null default 0,
  updated_at timestamptz not null default now()
);

insert into public.community_sync_state (id, revision)
values (1, 0)
on conflict (id) do nothing;

alter table public.community_app_payments enable row level security;
alter table public.community_sync_state enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'community_sync_state'
      and policyname = 'community_sync_state_read'
  ) then
    create policy community_sync_state_read
      on public.community_sync_state for select to authenticated
      using (public.current_app_role() in ('admin', 'treasurer'));
  end if;
end
$$;

grant select on public.community_sync_state to authenticated;

create or replace function public.load_community_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if coalesce(public.current_app_role(), '') not in ('admin', 'treasurer') then
    raise exception 'Only administrators and treasurers can read community data.'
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
    ), '[]'::jsonb),
    'syncRevision',
    coalesce((select s.revision from public.community_sync_state s where s.id = 1), 0)
  )
  into result;

  return result;
end;
$$;

create or replace function public.sync_community_app_data(
  p_data jsonb,
  p_expected_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  line jsonb;
  member_uuid uuid;
  loan_uuid uuid;
  payment_uuid uuid;
  payment_idempotency uuid;
  old_status text;
  old_status_revision integer;
  new_status_revision integer;
  new_status text;
  payment_month smallint;
  payment_year integer;
  payment_date date;
  payment_total numeric;
  payment_status text;
  payment_date_for_savings date;
  legacy_record_id text;
  line_key text;
  line_type text;
  line_fund text;
  line_direction smallint;
  line_amount numeric;
  loan_kind text;
  loan_status text;
  issue_date_value date;
  loan_record jsonb;
  original record;
  new_revision bigint;
  current_revision bigint;
begin
  if coalesce(public.current_app_role(), '') not in ('admin', 'treasurer') then
    raise exception 'Only administrators and treasurers can save community data.'
      using errcode = '42501';
  end if;

  if jsonb_typeof(p_data->'members') is distinct from 'array'
     or jsonb_typeof(p_data->'loans') is distinct from 'array'
     or jsonb_typeof(p_data->'transactions') is distinct from 'array' then
    raise exception 'Community data must contain members, loans, and transactions arrays.';
  end if;

  select revision into current_revision
  from public.community_sync_state
  where id = 1
  for update;

  if p_expected_revision is distinct from current_revision then
    raise exception 'STALE_COMMUNITY_REVISION: expected %, current %.',
      p_expected_revision, current_revision
      using errcode = '40001';
  end if;

  for item in select value from jsonb_array_elements(p_data->'members')
  loop
    update public.members
    set full_name = item->>'name',
        phone = nullif(item->>'phone', ''),
        photo_url = nullif(item->>'photo', '')
    where member_code = item->>'id';

    if not found then
      raise exception 'Unknown member code %; member records are not created or deleted by this sync.',
        item->>'id';
    end if;
  end loop;

  for loan_record in select value from jsonb_array_elements(p_data->'loans')
  loop
    legacy_record_id := loan_record->>'id';
    select m.id into member_uuid
    from public.members m
    where m.member_code = loan_record->>'memberId';

    if member_uuid is null then
      raise exception 'Loan % refers to unknown member code %.',
        legacy_record_id, loan_record->>'memberId';
    end if;

    if legacy_record_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      loan_uuid := legacy_record_id::uuid;
    else
      loan_uuid := md5('community-loan:' || legacy_record_id)::uuid;
    end if;

    loan_kind := coalesce(loan_record->>'kind', 'normal');
    loan_status := coalesce(loan_record->>'status', 'active');
    select l.status, l.community_status_revision
    into old_status, old_status_revision
    from public.loans l
    where l.community_legacy_id = legacy_record_id
    for update;
    new_status_revision := case
      when old_status is null then
        case when loan_status = 'cancelled' then 1 else 0 end
      when old_status is distinct from loan_status
        then coalesce(old_status_revision, 0) + 1
      else coalesce(old_status_revision, 0)
    end;
    issue_date_value := make_date(
      coalesce(
        nullif(loan_record->>'startYear', '')::integer,
        extract(year from coalesce(
          nullif(loan_record->>'createdAt', '')::timestamptz,
          current_timestamp
        ))::integer
      ),
      case loan_record->>'startMonth'
        when 'January' then 1 when 'February' then 2 when 'March' then 3
        when 'April' then 4 when 'May' then 5 when 'June' then 6
        when 'July' then 7 when 'August' then 8 when 'September' then 9
        when 'October' then 10 when 'November' then 11 when 'December' then 12
        else null
      end,
      1
    );

    insert into public.loans (
      id, member_id, principal_amount, monthly_interest_rate, issue_date,
      loan_type, status, notes, created_by, created_at,
      community_legacy_id, community_data, community_status_revision
    )
    values (
      loan_uuid, member_uuid, (loan_record->>'amount')::numeric,
      coalesce(nullif(loan_record->>'rate', '')::numeric, 3),
      issue_date_value, loan_kind, loan_status,
      coalesce(loan_record->>'note', ''), auth.uid(),
      coalesce(nullif(loan_record->>'createdAt', '')::timestamptz, now()),
      legacy_record_id,
      loan_record - 'id' - 'memberId' - 'amount' - 'rate' - 'startMonth'
        - 'startYear' - 'kind' - 'status' - 'note' - 'createdAt',
      new_status_revision
    )
    on conflict (community_legacy_id) do update
      set member_id = excluded.member_id,
          principal_amount = excluded.principal_amount,
          monthly_interest_rate = excluded.monthly_interest_rate,
          issue_date = excluded.issue_date,
          loan_type = excluded.loan_type,
          status = excluded.status,
          notes = excluded.notes,
          community_data = excluded.community_data,
          community_status_revision = excluded.community_status_revision;

    insert into public.transactions (
      id, idempotency_key, member_id, loan_id, transaction_type, fund,
      fund_direction, amount, transaction_date, month_number, financial_year,
      description, created_by, community_loan_id, community_line_key
    )
    values (
      md5('community-loan-ledger:' || loan_uuid::text || ':disbursement')::uuid,
      md5('community-loan-ledger:' || loan_uuid::text || ':disbursement')::uuid,
      member_uuid, loan_uuid,
      case loan_kind when 'small' then 'small_loan_disbursement'
        else 'normal_loan_disbursement' end,
      case loan_kind when 'small' then 'interest' else 'general' end,
      -1, (loan_record->>'amount')::numeric, issue_date_value,
      extract(month from issue_date_value)::smallint,
      extract(year from issue_date_value)::integer,
      coalesce(loan_record->>'note', 'Loan disbursement'),
      auth.uid(), loan_uuid, 'disbursement'
    )
    on conflict (community_loan_id, community_line_key)
      where community_loan_id is not null do nothing;

    if loan_status = 'cancelled' and old_status is distinct from 'cancelled' then
      select t.* into original
      from public.transactions t
      where t.community_loan_id = loan_uuid
        and t.community_line_key = 'disbursement';

      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, reversed_transaction_id,
        community_loan_id, community_line_key
      )
      values (
        md5('community-loan-reversal:' || loan_uuid::text || ':' ||
          new_status_revision::text)::uuid,
        md5('community-loan-reversal:' || loan_uuid::text || ':' ||
          new_status_revision::text)::uuid,
        original.member_id, original.loan_id, 'reversal', original.fund,
        -original.fund_direction, original.amount, original.transaction_date,
        original.month_number, original.financial_year,
        'Cancellation of loan ' || legacy_record_id, auth.uid(), original.id,
        loan_uuid, 'reversal:disbursement:' || new_status_revision::text
      )
      on conflict (community_loan_id, community_line_key)
        where community_loan_id is not null do nothing;
    elsif loan_status <> 'cancelled' and old_status = 'cancelled' then
      select t.* into original
      from public.transactions t
      where t.community_loan_id = loan_uuid
        and t.community_line_key =
          'reversal:disbursement:' || old_status_revision::text;

      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, reversed_transaction_id,
        community_loan_id, community_line_key
      )
      values (
        md5('community-loan-undo:' || loan_uuid::text || ':' ||
          new_status_revision::text)::uuid,
        md5('community-loan-undo:' || loan_uuid::text || ':' ||
          new_status_revision::text)::uuid,
        original.member_id, original.loan_id, 'reversal', original.fund,
        -original.fund_direction, original.amount, original.transaction_date,
        original.month_number, original.financial_year,
        'Undo cancellation of loan ' || legacy_record_id, auth.uid(), original.id,
        loan_uuid, 'undo:disbursement:' || new_status_revision::text
      )
      on conflict (community_loan_id, community_line_key)
        where community_loan_id is not null do nothing;
    end if;
  end loop;

  for item in select value from jsonb_array_elements(p_data->'transactions')
  loop
    legacy_record_id := item->>'id';
    select m.id into member_uuid
    from public.members m
    where m.member_code = item->>'memberId';

    if member_uuid is null then
      raise exception 'Payment % refers to unknown member code %.',
        legacy_record_id, item->>'memberId';
    end if;

    loan_uuid := null;
    if coalesce(item->>'type', '') <> 'regular'
       and nullif(item->>'loanId', '') is not null then
      select l.id into loan_uuid
      from public.loans l
      where l.community_legacy_id = item->>'loanId';
      if loan_uuid is null then
        raise exception 'Payment % refers to unknown loan %.',
          legacy_record_id, item->>'loanId';
      end if;
    end if;

    payment_date := coalesce(nullif(item->>'date', '')::date, current_date);
    payment_month := case item->>'month'
      when 'January' then 1 when 'February' then 2 when 'March' then 3
      when 'April' then 4 when 'May' then 5 when 'June' then 6
      when 'July' then 7 when 'August' then 8 when 'September' then 9
      when 'October' then 10 when 'November' then 11 when 'December' then 12
      else extract(month from payment_date)::smallint
    end;
    payment_year := extract(year from payment_date)::integer;
    payment_uuid := case
      when legacy_record_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then legacy_record_id::uuid
      else md5('community-payment:' || legacy_record_id)::uuid
    end;
    payment_idempotency := case
      when coalesce(item->>'idempotencyKey', '') ~*
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (item->>'idempotencyKey')::uuid
      else md5('community-payment-idempotency:' || legacy_record_id)::uuid
    end;
    new_status := case when item->>'status' = 'cancelled' then 'cancelled' else 'active' end;

    select p.status, p.status_revision
    into old_status, old_status_revision
    from public.community_app_payments p
    where p.legacy_id = legacy_record_id
    for update;
    new_status_revision := case
      when old_status is null then
        case when new_status = 'cancelled' then 1 else 0 end
      when old_status is distinct from new_status
        then coalesce(old_status_revision, 0) + 1
      else coalesce(old_status_revision, 0)
    end;

    insert into public.community_app_payments (
      id, legacy_id, idempotency_key, member_id, loan_id, payment_type,
      amount, transaction_date, month_number, financial_year, note, status,
      status_revision, cancelled_at, created_by, community_data
    )
    values (
      payment_uuid, legacy_record_id, payment_idempotency, member_uuid, loan_uuid,
      item->>'type', (item->>'amount')::numeric, payment_date,
      payment_month, payment_year, coalesce(item->>'note', ''), new_status,
      new_status_revision, nullif(item->>'cancelledAt', '')::timestamptz,
      auth.uid(),
      item - 'id' - 'idempotencyKey' - 'memberId' - 'loanId' - 'type'
        - 'amount' - 'date' - 'month' - 'note' - 'status' - 'cancelledAt'
        - 'ledgerLines'
    )
    on conflict (legacy_id) do update
      set member_id = excluded.member_id,
          loan_id = excluded.loan_id,
          payment_type = excluded.payment_type,
          amount = excluded.amount,
          transaction_date = excluded.transaction_date,
          month_number = excluded.month_number,
          financial_year = excluded.financial_year,
          note = excluded.note,
          status = excluded.status,
          status_revision = excluded.status_revision,
          cancelled_at = excluded.cancelled_at,
          community_data = excluded.community_data
    returning id into payment_uuid;

    if jsonb_typeof(item->'ledgerLines') is distinct from 'array' then
      raise exception 'Payment % has no normalized ledger lines; refresh/retry the app sync.',
        legacy_record_id;
    end if;

    if jsonb_array_length(item->'ledgerLines') = 0 then
      raise exception 'Payment % has no normalized ledger lines; refresh/retry the app sync.',
        legacy_record_id;
    end if;

    for line in select value from jsonb_array_elements(item->'ledgerLines')
    loop
      line_key := line->>'key';
      line_type := line->>'transactionType';
      line_fund := line->>'fund';
      line_direction := (line->>'fundDirection')::smallint;
      line_amount := (line->>'amount')::numeric;

      if line_key is null or line_type is null or line_type not in (
        'saving', 'normal_principal_repayment', 'small_principal_repayment',
        'interest_payment'
      ) or line_fund is null or line_fund not in ('general', 'interest')
         or line_direction is distinct from 1
         or line_amount is null or line_amount <= 0 then
        raise exception 'Payment % contains an invalid ledger line.', legacy_record_id;
      end if;

      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, community_payment_id, community_line_key
      )
      values (
        md5('community-ledger:' || payment_uuid::text || ':' || line_key)::uuid,
        md5('community-ledger:' || payment_uuid::text || ':' || line_key)::uuid,
        member_uuid, loan_uuid, line_type, line_fund, line_direction,
        line_amount, payment_date, payment_month, payment_year,
        coalesce(item->>'note', ''), auth.uid(), payment_uuid, line_key
      )
      on conflict (community_payment_id, community_line_key)
        where community_payment_id is not null do nothing;
    end loop;

    if new_status = 'cancelled' and old_status is distinct from 'cancelled' then
      for original in
        select t.*
        from public.transactions t
        where t.community_payment_id = payment_uuid
          and t.community_line_key not like 'reversal:%'
          and t.community_line_key not like 'undo:%'
      loop
        insert into public.transactions (
          id, idempotency_key, member_id, loan_id, transaction_type, fund,
          fund_direction, amount, transaction_date, month_number, financial_year,
          description, created_by, reversed_transaction_id,
          community_payment_id, community_line_key
        )
        values (
          md5('community-reversal:' || original.id::text || ':' ||
            new_status_revision::text)::uuid,
          md5('community-reversal:' || original.id::text || ':' ||
            new_status_revision::text)::uuid,
          original.member_id, original.loan_id, 'reversal', original.fund,
          -original.fund_direction, original.amount, original.transaction_date,
          original.month_number, original.financial_year,
          'Cancellation of payment ' || legacy_record_id, auth.uid(), original.id,
          payment_uuid,           'reversal:' || new_status_revision::text || ':' || original.community_line_key
        )
        on conflict (community_payment_id, community_line_key)
          where community_payment_id is not null do nothing;
      end loop;
    elsif new_status = 'active' and old_status = 'cancelled' then
      for original in
        select t.*
        from public.transactions t
        where t.community_payment_id = payment_uuid
          and t.community_line_key like
            'reversal:' || old_status_revision::text || ':%'
      loop
        insert into public.transactions (
          id, idempotency_key, member_id, loan_id, transaction_type, fund,
          fund_direction, amount, transaction_date, month_number, financial_year,
          description, created_by, reversed_transaction_id,
          community_payment_id, community_line_key
        )
        values (
          md5('community-undo:' || original.id::text || ':' ||
            new_status_revision::text)::uuid,
          md5('community-undo:' || original.id::text || ':' ||
            new_status_revision::text)::uuid,
          original.member_id, original.loan_id, 'reversal', original.fund,
          -original.fund_direction, original.amount, original.transaction_date,
          original.month_number, original.financial_year,
          'Undo cancellation of payment ' || legacy_record_id, auth.uid(), original.id,
          payment_uuid, 'undo:' || new_status_revision::text || ':' ||
            original.community_line_key
        )
        on conflict (community_payment_id, community_line_key)
          where community_payment_id is not null do nothing;
      end loop;
    end if;

    if item->>'type' = 'regular' then
      select coalesce(sum(p.amount) filter (where p.status = 'active'), 0),
             max(p.transaction_date) filter (where p.status = 'active')
      into payment_total, payment_date_for_savings
      from public.community_app_payments p
      where p.member_id = member_uuid
        and p.month_number = payment_month
        and p.financial_year = payment_year
        and p.payment_type = 'regular';

      payment_status := case when payment_total > 0 then 'paid' else 'pending' end;

      insert into public.monthly_savings (
        member_id, month_number, financial_year, amount, payment_date,
        payment_status, created_by, updated_at
      )
      values (
        member_uuid, payment_month, payment_year, payment_total,
        payment_date_for_savings, payment_status, auth.uid(), now()
      )
      on conflict (member_id, month_number, financial_year) do update
        set amount = excluded.amount,
            payment_date = excluded.payment_date,
            payment_status = excluded.payment_status,
            updated_at = now();
    end if;
  end loop;

  update public.community_sync_state
  set revision = revision + 1,
      updated_at = now()
  where id = 1
  returning revision into new_revision;

  return jsonb_build_object('revision', new_revision);
end;
$$;

grant execute on function public.load_community_data() to authenticated;
grant execute on function public.sync_community_app_data(jsonb, bigint) to authenticated;
revoke all on function public.load_community_data() from public;
revoke all on function public.sync_community_app_data(jsonb, bigint) from public;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'community_sync_state'
    ) then
    alter publication supabase_realtime add table public.community_sync_state;
  end if;
end
$$;

commit;

notify pgrst, 'reload schema';
