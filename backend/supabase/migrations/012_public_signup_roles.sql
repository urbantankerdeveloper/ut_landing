create table if not exists public.profile_roles (
  profile_id uuid not null references public.profiles(id) on delete cascade,
  role public.user_role not null,
  created_at timestamptz not null default now(),
  primary key (profile_id, role)
);

insert into public.profile_roles (profile_id, role)
select id, role
from public.profiles
on conflict (profile_id, role) do nothing;

create index if not exists profile_roles_role_profile_idx
  on public.profile_roles (role, profile_id);

alter table public.profile_roles enable row level security;
revoke all on public.profile_roles from public, anon, authenticated;
grant all on public.profile_roles to service_role;

create or replace function public.add_initial_profile_role()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profile_roles (profile_id, role)
  values (new.id, new.role)
  on conflict (profile_id, role) do nothing;
  return new;
end;
$$;

revoke all on function public.add_initial_profile_role() from public, anon, authenticated;
grant execute on function public.add_initial_profile_role() to service_role;

drop trigger if exists profiles_add_initial_role on public.profiles;
create trigger profiles_add_initial_role
  after insert on public.profiles
  for each row execute function public.add_initial_profile_role();

alter table public.profiles
  drop constraint if exists profiles_admin_role_check;

alter table public.profiles
  add constraint profiles_admin_role_check
  check (admin_role is null or admin_role in ('super_admin', 'operations', 'finance'));
