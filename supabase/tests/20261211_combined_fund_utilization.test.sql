begin;

do $$
declare
  result jsonb;
  failed boolean;
  sync_definition text;
  after_sync_definition text;
  effective_general numeric;
  effective_interest numeric;
  lock_position integer;
  revision_check_position integer;
  sync_call_position integer;
  projected_balance_position integer;
  restored_legacy_debit_position integer;
  allocation_position integer;
  final_balance_check_position integer;
  idempotent_line_position integer;
begin
  result := public.community_resolve_combined_fund_allocations(
    jsonb_build_array(
      jsonb_build_object(
        'id', 'normal-1', 'amount', 120,
        'generalFundUsed', 100, 'interestFundUsed', 20
      ),
      jsonb_build_object(
        'id', 'small-1', 'amount', 30,
        'generalFundUsed', 0, 'interestFundUsed', 30
      )
    ),
    100,
    50
  );
  if result #>> '{allocations,normal-1,generalFundUsed}' <> '100'
     or result #>> '{allocations,small-1,interestFundUsed}' <> '30'
     or (result->>'generalBalance')::numeric <> 0
     or (result->>'interestBalance')::numeric <> 0 then
    raise exception 'Multiple-loan General-first allocation regression failed.';
  end if;

  result := public.community_resolve_combined_fund_allocations(
    jsonb_build_array(jsonb_build_object('id', 'auto-allocation', 'amount', 20)),
    10,
    20
  );
  if result #>> '{allocations,auto-allocation,generalFundUsed}' <> '10'
     or result #>> '{allocations,auto-allocation,interestFundUsed}' <> '10' then
    raise exception 'Automatic allocation for an omitted legacy payload failed.';
  end if;

  effective_general := 70 + 20;
  effective_interest := 20;
  result := public.community_resolve_combined_fund_allocations(
    jsonb_build_array(jsonb_build_object(
      'id', 'repayment-batch', 'amount', 100,
      'generalFundUsed', 90, 'interestFundUsed', 10
    )),
    effective_general,
    effective_interest
  );
  if result #>> '{allocations,repayment-batch,generalFundUsed}' <> '90'
     or result #>> '{allocations,repayment-batch,interestFundUsed}' <> '10' then
    raise exception 'Repayment plus new-loan allocation regression failed.';
  end if;

  effective_general := 25;
  effective_interest := 10 + 30;
  result := public.community_resolve_combined_fund_allocations(
    jsonb_build_array(jsonb_build_object(
      'id', 'interest-receipt-batch', 'amount', 50,
      'generalFundUsed', 25, 'interestFundUsed', 25
    )),
    effective_general,
    effective_interest
  );
  if result #>> '{allocations,interest-receipt-batch,interestFundUsed}' <> '25' then
    raise exception 'Interest receipt plus new-loan allocation regression failed.';
  end if;

  effective_general := 50 + 30 - 30;
  effective_interest := 20;
  result := public.community_resolve_combined_fund_allocations(
    jsonb_build_array(jsonb_build_object(
      'id', 'cancel-reactivate-batch', 'amount', 60,
      'generalFundUsed', 50, 'interestFundUsed', 10
    )),
    effective_general,
    effective_interest
  );
  if result #>> '{allocations,cancel-reactivate-batch,generalFundUsed}' <> '50'
     or result #>> '{allocations,cancel-reactivate-batch,interestFundUsed}' <> '10' then
    raise exception 'Cancellation/reactivation balance regression failed.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(jsonb_build_object(
        'id', 'null-allocation', 'amount', 10,
        'generalFundUsed', null, 'interestFundUsed', 10
      )),
      10,
      10
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'NULL allocation was not rejected.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(jsonb_build_object(
        'id', 'invalid-numeric', 'amount', 10,
        'generalFundUsed', 'not-a-number', 'interestFundUsed', 10
      )),
      10,
      10
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'Invalid numeric allocation was not rejected.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(jsonb_build_object(
        'id', 'negative-allocation', 'amount', 10,
        'generalFundUsed', -1, 'interestFundUsed', 11
      )),
      10,
      10
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'Negative allocation was not rejected.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(jsonb_build_object(
        'id', 'incorrect-total', 'amount', 10,
        'generalFundUsed', 4, 'interestFundUsed', 5
      )),
      10,
      10
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'Incorrect allocation total was not rejected.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(
        jsonb_build_object(
          'id', 'wrong-first', 'amount', 100,
          'generalFundUsed', 0, 'interestFundUsed', 100
        ),
        jsonb_build_object(
          'id', 'second-loan', 'amount', 100,
          'generalFundUsed', 100, 'interestFundUsed', 0
        )
      ),
      100,
      100
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'Per-loan General-first allocation was not enforced.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(jsonb_build_object(
        'id', 'overdraw', 'amount', 51
      )),
      50,
      0
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'Insufficient funds were not rejected.';
  end if;

  failed := false;
  begin
    perform public.community_resolve_combined_fund_allocations(
      jsonb_build_array(jsonb_build_object(
        'id', 'negative-general', 'amount', 91
      )),
      -10,
      100
    );
  exception when others then
    failed := true;
  end;
  if not failed then
    raise exception 'Negative General Fund was ignored in the combined-balance check.';
  end if;

  sync_definition := lower(pg_get_functiondef(
    'public.sync_community_app_data(jsonb,bigint)'::regprocedure
  ));
  lock_position := position('for update' in sync_definition);
  revision_check_position :=
    position('stale_community_revision' in sync_definition);
  sync_call_position := position('sync_community_app_data_v1' in sync_definition);
  after_sync_definition := substring(sync_definition from sync_call_position);
  projected_balance_position :=
    position('sum(t.amount * t.fund_direction)' in after_sync_definition);
  restored_legacy_debit_position :=
    position('general_balance := general_balance + loan_amount' in after_sync_definition);
  allocation_position :=
    position('community_resolve_combined_fund_allocations' in after_sync_definition);
  final_balance_check_position :=
    position('sync would result in a negative fund balance' in after_sync_definition);
  idempotent_line_position :=
    position('on conflict (community_loan_id, community_line_key)' in sync_definition);
  if lock_position = 0
     or revision_check_position = 0
     or sync_call_position = 0
     or lock_position > sync_call_position
     or revision_check_position > sync_call_position
     or projected_balance_position = 0
     or restored_legacy_debit_position <= projected_balance_position
     or allocation_position <= projected_balance_position
     or allocation_position <= restored_legacy_debit_position
     or final_balance_check_position <= allocation_position
     or idempotent_line_position = 0 then
    raise exception
      'Sync lock, revision, post-sync projection, or final-balance guard is missing or out of order.';
  end if;
end
$$;

rollback;
