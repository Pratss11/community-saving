begin;

do $$
begin
  if to_regprocedure('public.sync_community_app_data(jsonb,bigint)') is null then
    raise exception
      'Combined-fund migration requires the existing sync_community_app_data(jsonb,bigint) function.';
  end if;

  if to_regprocedure('public.sync_community_app_data_v1(jsonb,bigint)') is not null then
    raise exception
      'The original sync function already exists as sync_community_app_data_v1; do not apply this migration again.';
  end if;

  if not exists (
    select 1 from public.community_sync_state where id = 1
  ) then
    raise exception
      'Combined-fund migration requires community_sync_state row id=1.';
  end if;
end
$$;

alter function public.sync_community_app_data(jsonb, bigint)
  rename to sync_community_app_data_v1;

revoke all on function public.sync_community_app_data_v1(jsonb, bigint)
  from public, authenticated;

create function public.community_resolve_combined_fund_allocations(
  p_loan_records jsonb,
  p_general_balance numeric,
  p_interest_balance numeric
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  loan_record jsonb;
  legacy_record_id text;
  loan_amount numeric;
  general_used numeric;
  interest_used numeric;
  expected_general numeric;
  expected_interest numeric;
  general_balance numeric := p_general_balance;
  interest_balance numeric := p_interest_balance;
  resolved_allocations jsonb := '{}'::jsonb;
  seen_loan_ids text[] := array[]::text[];
begin
  if jsonb_typeof(p_loan_records) is distinct from 'array' then
    raise exception 'Combined-fund allocation input must be a JSON array.';
  end if;

  if general_balance is null or interest_balance is null then
    raise exception 'Effective fund balances cannot be NULL.';
  end if;

  for loan_record in
    select item.value
    from jsonb_array_elements(p_loan_records) with ordinality as item(value, ordinality)
    order by item.ordinality
  loop
    legacy_record_id := loan_record->>'id';
    if coalesce(legacy_record_id, '') = ''
       or legacy_record_id = any(seen_loan_ids) then
      raise exception 'Combined-fund allocation input contains a missing or duplicate loan ID.';
    end if;
    seen_loan_ids := array_append(seen_loan_ids, legacy_record_id);

    if jsonb_typeof(loan_record->'amount') is distinct from 'number' then
      raise exception 'Loan % has an invalid loan amount.', legacy_record_id;
    end if;
    begin
      loan_amount := (loan_record->>'amount')::numeric;
    exception
      when invalid_text_representation or numeric_value_out_of_range then
        raise exception 'Loan % has an invalid loan amount.', legacy_record_id
          using errcode = '22023';
    end;
    if loan_amount <= 0 then
      raise exception 'Loan % must have a positive loan amount.', legacy_record_id;
    end if;

    if (loan_record ? 'generalFundUsed')
       is distinct from (loan_record ? 'interestFundUsed') then
      raise exception 'Loan % has incomplete fund allocation data.', legacy_record_id;
    end if;
    if loan_record ? 'generalFundUsed' then
      if jsonb_typeof(loan_record->'generalFundUsed') is distinct from 'number'
         or jsonb_typeof(loan_record->'interestFundUsed') is distinct from 'number' then
        raise exception 'Loan % allocation amounts must be non-NULL JSON numbers.',
          legacy_record_id;
      end if;
      begin
        general_used := (loan_record->>'generalFundUsed')::numeric;
        interest_used := (loan_record->>'interestFundUsed')::numeric;
      exception
        when invalid_text_representation or numeric_value_out_of_range then
          raise exception 'Loan % has invalid numeric fund allocations.',
            legacy_record_id using errcode = '22023';
      end;
      if general_used is null or interest_used is null then
        raise exception 'Loan % allocation amounts cannot be NULL.', legacy_record_id;
      end if;
      if general_used < 0 or interest_used < 0 then
        raise exception 'Loan % allocation amounts cannot be negative.', legacy_record_id;
      end if;
      if abs(general_used + interest_used - loan_amount) > 0.005 then
        raise exception 'Loan % allocation total does not equal its loan amount.',
          legacy_record_id;
      end if;
    end if;

    expected_general := least(
      loan_amount,
      greatest(0, general_balance),
      greatest(0, general_balance + interest_balance)
    );
    expected_interest := loan_amount - expected_general;

    if loan_amount > greatest(0, general_balance + interest_balance) + 0.005
       or expected_interest > greatest(0, interest_balance) + 0.005 then
      raise exception
        'Combined available fund is insufficient for loan %.', legacy_record_id;
    end if;

    if loan_record ? 'generalFundUsed'
       and (
         abs(general_used - expected_general) > 0.005
         or abs(interest_used - expected_interest) > 0.005
       ) then
      raise exception
        'Loan % must use its available General Fund before the Interest Fund.',
        legacy_record_id;
    end if;

    resolved_allocations := resolved_allocations || jsonb_build_object(
      legacy_record_id,
      jsonb_build_object(
        'generalFundUsed', expected_general,
        'interestFundUsed', expected_interest
      )
    );
    general_balance := general_balance - expected_general;
    interest_balance := interest_balance - expected_interest;

  end loop;

  return jsonb_build_object(
    'allocations', resolved_allocations,
    'generalBalance', general_balance,
    'interestBalance', interest_balance
  );
end;
$$;

create function public.sync_community_app_data(
  p_data jsonb,
  p_expected_revision bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
  loan_record jsonb;
  loan_uuid uuid;
  legacy_record_id text;
  loan_amount numeric;
  general_used numeric;
  interest_used numeric;
  general_balance numeric := 0;
  interest_balance numeric := 0;
  candidate_loan_records jsonb := '[]'::jsonb;
  resolved_allocations jsonb := '{}'::jsonb;
  allocation_record jsonb;
  new_loan_ids text[] := array[]::text[];
  seen_loan_ids text[] := array[]::text[];
  source_fund text;
  destination_fund text;
  adjustment_amount numeric;
  existing_status text;
  requested_status text;
  original record;
  secondary_reversal_id uuid;
  current_revision bigint;
begin
  if coalesce(public.current_app_role(), '') not in ('admin', 'treasurer') then
    raise exception 'Only administrators and treasurers can save community data.'
      using errcode = '42501';
  end if;

  select s.revision into current_revision
  from public.community_sync_state s
  where s.id = 1
  for update;

  if p_expected_revision is distinct from current_revision then
    raise exception 'STALE_COMMUNITY_REVISION: expected %, current %.',
      p_expected_revision, current_revision
      using errcode = '40001';
  end if;

  if jsonb_typeof(p_data->'loans') is distinct from 'array' then
    raise exception 'Community data must contain a loans array.';
  end if;

  for loan_record in
    select item.value
    from jsonb_array_elements(p_data->'loans') with ordinality as item(value, ordinality)
    order by item.ordinality
  loop
    legacy_record_id := loan_record->>'id';
    if coalesce(legacy_record_id, '') = ''
       or legacy_record_id = any(seen_loan_ids) then
      raise exception 'Loan data contains a missing or duplicate loan ID.';
    end if;
    seen_loan_ids := array_append(seen_loan_ids, legacy_record_id);

    if jsonb_typeof(loan_record->'amount') is distinct from 'number' then
      raise exception 'Loan % has an invalid loan amount.', legacy_record_id;
    end if;
    begin
      loan_amount := (loan_record->>'amount')::numeric;
    exception
      when invalid_text_representation or numeric_value_out_of_range then
        raise exception 'Loan % has an invalid loan amount.', legacy_record_id
          using errcode = '22023';
    end;
    if loan_amount <= 0 then
      raise exception 'Loan % must have a positive loan amount.', legacy_record_id;
    end if;

    if (loan_record ? 'generalFundUsed')
       is distinct from (loan_record ? 'interestFundUsed') then
      raise exception 'Loan % has incomplete fund allocation data.', legacy_record_id;
    end if;
    if loan_record ? 'generalFundUsed' then
      if jsonb_typeof(loan_record->'generalFundUsed') is distinct from 'number'
         or jsonb_typeof(loan_record->'interestFundUsed') is distinct from 'number' then
        raise exception 'Loan % allocation amounts must be non-NULL JSON numbers.',
          legacy_record_id;
      end if;
      begin
        general_used := (loan_record->>'generalFundUsed')::numeric;
        interest_used := (loan_record->>'interestFundUsed')::numeric;
      exception
        when invalid_text_representation or numeric_value_out_of_range then
          raise exception 'Loan % has invalid numeric fund allocations.',
            legacy_record_id using errcode = '22023';
      end;
      if general_used is null or interest_used is null then
        raise exception 'Loan % allocation amounts cannot be NULL.', legacy_record_id;
      end if;
      if general_used < 0 or interest_used < 0 then
        raise exception 'Loan % allocation amounts cannot be negative.', legacy_record_id;
      end if;
      if abs(general_used + interest_used - loan_amount) > 0.005 then
        raise exception 'Loan % allocation total does not equal its loan amount.',
          legacy_record_id;
      end if;
    end if;

    select l.status into existing_status
    from public.loans l
    where l.community_legacy_id = legacy_record_id
    for update;

    requested_status := coalesce(loan_record->>'status', 'active');
    if requested_status <> 'cancelled' and existing_status is null then
      candidate_loan_records := candidate_loan_records ||
        jsonb_build_array(loan_record);
      new_loan_ids := array_append(new_loan_ids, legacy_record_id);
    end if;
  end loop;

  result := public.sync_community_app_data_v1(p_data, p_expected_revision);

  for loan_record in
    select item.value
    from jsonb_array_elements(p_data->'loans') with ordinality as item(value, ordinality)
    order by item.ordinality
  loop
    legacy_record_id := loan_record->>'id';

    select l.id, l.principal_amount
    into loan_uuid, loan_amount
    from public.loans l
    where l.community_legacy_id = legacy_record_id
    for update;

    if loan_uuid is null then
      raise exception 'Loan % was not stored by the community sync.', legacy_record_id;
    end if;
    if legacy_record_id = any(new_loan_ids) then
      continue;
    end if;

    loan_amount := (loan_record->>'amount')::numeric;
    if (loan_record ? 'generalFundUsed')
       is distinct from (loan_record ? 'interestFundUsed') then
      raise exception 'Loan % has incomplete fund allocation data.', legacy_record_id;
    end if;

    if loan_record ? 'generalFundUsed' then
      general_used := (loan_record->>'generalFundUsed')::numeric;
      interest_used := (loan_record->>'interestFundUsed')::numeric;
    elsif loan_record->>'kind' = 'small' then
      general_used := 0;
      interest_used := loan_amount;
    else
      general_used := loan_amount;
      interest_used := 0;
    end if;

    if general_used < 0
       or interest_used < 0
       or abs(general_used + interest_used - loan_amount) > 0.005 then
      raise exception 'Loan % has invalid fund allocation amounts.', legacy_record_id;
    end if;

    update public.loans
    set community_data = community_data || jsonb_build_object(
      'generalFundUsed', general_used,
      'interestFundUsed', interest_used,
      'startYear', extract(year from issue_date)::integer
    )
    where id = loan_uuid;

    source_fund := case
      when loan_record->>'kind' = 'small' then 'interest'
      else 'general'
    end;
    destination_fund := case
      when source_fund = 'general' then 'interest'
      else 'general'
    end;
    adjustment_amount := case
      when source_fund = 'general' then interest_used
      else general_used
    end;

    if adjustment_amount > 0 then
      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, reversed_transaction_id,
        community_loan_id, community_line_key
      )
      select
        md5('community-loan-allocation-source:' || loan_uuid::text)::uuid,
        md5('community-loan-allocation-source:' || loan_uuid::text)::uuid,
        t.member_id, t.loan_id, 'reversal', source_fund, 1,
        adjustment_amount, t.transaction_date, t.month_number, t.financial_year,
        'Fund allocation for loan ' || legacy_record_id, t.created_by, t.id,
        loan_uuid, 'allocation:source'
      from public.transactions t
      where t.community_loan_id = loan_uuid
        and t.community_line_key = 'disbursement'
      on conflict (community_loan_id, community_line_key)
        where community_loan_id is not null do nothing;

      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, community_loan_id, community_line_key
      )
      select
        md5('community-loan-allocation-destination:' || loan_uuid::text)::uuid,
        md5('community-loan-allocation-destination:' || loan_uuid::text)::uuid,
        t.member_id, t.loan_id,
        case loan_record->>'kind' when 'small' then 'small_loan_disbursement'
          else 'normal_loan_disbursement' end,
        destination_fund, -1, adjustment_amount, t.transaction_date,
        t.month_number, t.financial_year,
        'Fund allocation for loan ' || legacy_record_id, t.created_by,
        loan_uuid, 'allocation:destination'
      from public.transactions t
      where t.community_loan_id = loan_uuid
        and t.community_line_key = 'disbursement'
      on conflict (community_loan_id, community_line_key)
        where community_loan_id is not null do nothing;

      for original in
        select t.*
        from public.transactions t
        where t.community_loan_id = loan_uuid
          and t.community_line_key like 'reversal:disbursement:%'
          and position(':allocation:' in t.community_line_key) = 0
      loop
        insert into public.transactions (
          id, idempotency_key, member_id, loan_id, transaction_type, fund,
          fund_direction, amount, transaction_date, month_number, financial_year,
          description, created_by, reversed_transaction_id,
          community_loan_id, community_line_key
        )
        select
          md5('community-loan-allocation-reversal:' || original.id::text ||
            ':' || allocation_line.community_line_key)::uuid,
          md5('community-loan-allocation-reversal:' || original.id::text ||
            ':' || allocation_line.community_line_key)::uuid,
          allocation_line.member_id, allocation_line.loan_id, 'reversal',
          allocation_line.fund, -allocation_line.fund_direction,
          allocation_line.amount, original.transaction_date,
          original.month_number, original.financial_year,
          'Fund allocation cancellation for loan ' || legacy_record_id,
          original.created_by, allocation_line.id, loan_uuid,
          original.community_line_key || ':' ||
            allocation_line.community_line_key
        from public.transactions allocation_line
        where allocation_line.community_loan_id = loan_uuid
          and allocation_line.community_line_key in (
            'allocation:source', 'allocation:destination'
          )
        on conflict (community_loan_id, community_line_key)
          where community_loan_id is not null do nothing;
      end loop;

      for original in
        select
          undo_line.id as undo_id,
          undo_line.community_line_key as undo_key,
          undo_line.member_id,
          undo_line.loan_id,
          undo_line.transaction_date,
          undo_line.month_number,
          undo_line.financial_year,
          undo_line.created_by,
          reversal_line.community_line_key as reversal_key,
          allocation_line.id as allocation_id,
          allocation_line.community_line_key as allocation_key,
          allocation_line.fund,
          allocation_line.fund_direction,
          allocation_line.amount
        from public.transactions undo_line
        join public.transactions reversal_line
          on reversal_line.id = undo_line.reversed_transaction_id
        cross join public.transactions allocation_line
        where undo_line.community_loan_id = loan_uuid
          and undo_line.community_line_key like 'undo:disbursement:%'
          and position(':allocation:' in undo_line.community_line_key) = 0
          and reversal_line.community_line_key like 'reversal:disbursement:%'
          and position(':allocation:' in reversal_line.community_line_key) = 0
          and allocation_line.community_loan_id = loan_uuid
          and allocation_line.community_line_key in (
            'allocation:source', 'allocation:destination'
          )
      loop
        select t.id into secondary_reversal_id
        from public.transactions t
        where t.community_loan_id = loan_uuid
          and t.community_line_key =
            original.reversal_key || ':' || original.allocation_key;

        if secondary_reversal_id is null then
          raise exception 'Loan % has an incomplete fund allocation reversal.',
            legacy_record_id;
        end if;

        insert into public.transactions (
          id, idempotency_key, member_id, loan_id, transaction_type, fund,
          fund_direction, amount, transaction_date, month_number, financial_year,
          description, created_by, reversed_transaction_id,
          community_loan_id, community_line_key
        )
        values (
          md5('community-loan-allocation-undo:' || original.undo_id::text ||
            ':' || original.allocation_key)::uuid,
          md5('community-loan-allocation-undo:' || original.undo_id::text ||
            ':' || original.allocation_key)::uuid,
          original.member_id, original.loan_id, 'reversal', original.fund,
          original.fund_direction, original.amount, original.transaction_date,
          original.month_number, original.financial_year,
          'Fund allocation cancellation undo for loan ' || legacy_record_id,
          original.created_by, secondary_reversal_id,
          loan_uuid, original.undo_key || ':' || original.allocation_key
        )
        on conflict (community_loan_id, community_line_key)
          where community_loan_id is not null do nothing;
      end loop;
    end if;
  end loop;

  select
    coalesce(sum(t.amount * t.fund_direction)
      filter (where t.fund = 'general'), 0),
    coalesce(sum(t.amount * t.fund_direction)
      filter (where t.fund = 'interest'), 0)
  into general_balance, interest_balance
  from public.transactions t;

  for loan_record in
    select item.value
    from jsonb_array_elements(candidate_loan_records) with ordinality as item(value, ordinality)
    order by item.ordinality
  loop
    loan_amount := (loan_record->>'amount')::numeric;
    if loan_record->>'kind' = 'small' then
      interest_balance := interest_balance + loan_amount;
    else
      general_balance := general_balance + loan_amount;
    end if;
  end loop;

  allocation_record := public.community_resolve_combined_fund_allocations(
    candidate_loan_records,
    general_balance,
    interest_balance
  );
  resolved_allocations := allocation_record->'allocations';

  for loan_record in
    select item.value
    from jsonb_array_elements(candidate_loan_records) with ordinality as item(value, ordinality)
    order by item.ordinality
  loop
    legacy_record_id := loan_record->>'id';
    select l.id, l.principal_amount
    into loan_uuid, loan_amount
    from public.loans l
    where l.community_legacy_id = legacy_record_id
    for update;

    if loan_uuid is null then
      raise exception 'Loan % was not stored by the community sync.', legacy_record_id;
    end if;

    allocation_record := resolved_allocations->legacy_record_id;
    general_used := (allocation_record->>'generalFundUsed')::numeric;
    interest_used := (allocation_record->>'interestFundUsed')::numeric;
    loan_amount := (loan_record->>'amount')::numeric;

    update public.loans
    set community_data = community_data || jsonb_build_object(
      'generalFundUsed', general_used,
      'interestFundUsed', interest_used,
      'startYear', extract(year from issue_date)::integer
    )
    where id = loan_uuid;

    source_fund := case
      when loan_record->>'kind' = 'small' then 'interest'
      else 'general'
    end;
    destination_fund := case
      when source_fund = 'general' then 'interest'
      else 'general'
    end;
    adjustment_amount := case
      when source_fund = 'general' then interest_used
      else general_used
    end;

    if adjustment_amount > 0 then
      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, reversed_transaction_id,
        community_loan_id, community_line_key
      )
      select
        md5('community-loan-allocation-source:' || loan_uuid::text)::uuid,
        md5('community-loan-allocation-source:' || loan_uuid::text)::uuid,
        t.member_id, t.loan_id, 'reversal', source_fund, 1,
        adjustment_amount, t.transaction_date, t.month_number, t.financial_year,
        'Fund allocation for loan ' || legacy_record_id, t.created_by, t.id,
        loan_uuid, 'allocation:source'
      from public.transactions t
      where t.community_loan_id = loan_uuid
        and t.community_line_key = 'disbursement'
      on conflict (community_loan_id, community_line_key)
        where community_loan_id is not null do nothing;

      insert into public.transactions (
        id, idempotency_key, member_id, loan_id, transaction_type, fund,
        fund_direction, amount, transaction_date, month_number, financial_year,
        description, created_by, community_loan_id, community_line_key
      )
      select
        md5('community-loan-allocation-destination:' || loan_uuid::text)::uuid,
        md5('community-loan-allocation-destination:' || loan_uuid::text)::uuid,
        t.member_id, t.loan_id,
        case loan_record->>'kind' when 'small' then 'small_loan_disbursement'
          else 'normal_loan_disbursement' end,
        destination_fund, -1, adjustment_amount, t.transaction_date,
        t.month_number, t.financial_year,
        'Fund allocation for loan ' || legacy_record_id, t.created_by,
        loan_uuid, 'allocation:destination'
      from public.transactions t
      where t.community_loan_id = loan_uuid
        and t.community_line_key = 'disbursement'
      on conflict (community_loan_id, community_line_key)
        where community_loan_id is not null do nothing;
    end if;
  end loop;

  select
    coalesce(sum(t.amount * t.fund_direction)
      filter (where t.fund = 'general'), 0),
    coalesce(sum(t.amount * t.fund_direction)
      filter (where t.fund = 'interest'), 0)
  into general_balance, interest_balance
  from public.transactions t;

  if general_balance < -0.005
     or interest_balance < -0.005
     or general_balance + interest_balance < -0.005 then
    raise exception
      'Sync would result in a negative fund balance (General %, Interest %); all changes were rejected.',
      general_balance, interest_balance;
  end if;

  return result;
end;
$$;

revoke all on function public.sync_community_app_data(jsonb, bigint) from public;
grant execute on function public.sync_community_app_data(jsonb, bigint)
  to authenticated;
revoke all on function public.community_resolve_combined_fund_allocations(
  jsonb, numeric, numeric
) from public, authenticated;

commit;
