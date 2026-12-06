begin;

create table if not exists public.community_app_state_backups (
  backup_id uuid primary key default gen_random_uuid(),
  source_id text not null,
  data jsonb not null,
  source_updated_by uuid,
  source_updated_at timestamptz not null,
  backed_up_at timestamptz not null default now()
);

alter table public.community_app_state_backups enable row level security;

do $$
declare
  source_rows integer;
begin
  select count(*) into source_rows
  from public.community_app_state
  where id = 'main';

  if source_rows <> 1 then
    raise exception 'Expected exactly one community_app_state row with id=main; found %',
      source_rows;
  end if;

  insert into public.community_app_state_backups
    (source_id, data, source_updated_by, source_updated_at)
  select id, data, updated_by, updated_at
  from public.community_app_state
  where id = 'main';
end
$$;

commit;

select backup_id, source_id, source_updated_at, backed_up_at
from public.community_app_state_backups
where source_id = 'main'
order by backed_up_at desc
limit 1;
