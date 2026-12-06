create table if not exists public.user_profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text,
  role text not null default 'viewer'
    check (role in ('admin', 'treasurer', 'viewer')),
  member_id text
);

create table if not exists public.community_app_state (
  id text primary key,
  data jsonb not null,
  updated_by uuid references auth.users (id),
  updated_at timestamptz not null default now()
);

alter table public.user_profiles enable row level security;
alter table public.community_app_state enable row level security;

create or replace function public.can_manage_community_finances()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.user_profiles
    where id = auth.uid()
      and role in ('admin', 'treasurer')
  );
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'user_profiles'
      and policyname = 'profiles_read_own'
  ) then
    create policy profiles_read_own
      on public.user_profiles for select to authenticated
      using (id = auth.uid());
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'community_app_state'
      and policyname = 'community_state_read'
  ) then
    create policy community_state_read
      on public.community_app_state for select to authenticated
      using (true);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'community_app_state'
      and policyname = 'community_state_insert'
  ) then
    create policy community_state_insert
      on public.community_app_state for insert to authenticated
      with check (
        public.can_manage_community_finances()
        and updated_by = auth.uid()
      );
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'community_app_state'
      and policyname = 'community_state_update'
  ) then
    create policy community_state_update
      on public.community_app_state for update to authenticated
      using (public.can_manage_community_finances())
      with check (
        public.can_manage_community_finances()
        and updated_by = auth.uid()
      );
  end if;
end
$$;

grant usage on schema public to authenticated;
grant select on public.user_profiles to authenticated;
grant select, insert, update on public.community_app_state to authenticated;
grant execute on function public.can_manage_community_finances() to authenticated;

insert into public.user_profiles (id, full_name, role)
select
  id,
  coalesce(raw_user_meta_data ->> 'full_name', ''),
  'viewer'
from auth.users
on conflict (id) do nothing;

create or replace function public.create_community_user_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.user_profiles (id, full_name, role)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    'viewer'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgname = 'on_auth_user_created_community_profile'
      and tgrelid = 'auth.users'::regclass
  ) then
    create trigger on_auth_user_created_community_profile
      after insert on auth.users
      for each row execute function public.create_community_user_profile();
  end if;
end
$$;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'community_app_state'
    ) then
    alter publication supabase_realtime add table public.community_app_state;
  end if;
end
$$;
