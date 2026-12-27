alter table public.profiles
  add column if not exists admin_role text;

update public.profiles
set admin_role = 'super_admin'
where role = 'admin'
  and admin_role is null;

alter table public.profiles
  drop constraint if exists profiles_admin_role_check;

alter table public.profiles
  add constraint profiles_admin_role_check
  check (
    (role = 'admin' and admin_role is not null and admin_role in ('super_admin', 'operations', 'finance'))
    or (role <> 'admin' and admin_role is null)
  );

create table if not exists public.admin_mfa_sessions (
  session_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  verified_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists admin_mfa_sessions_expiry_idx
  on public.admin_mfa_sessions(expires_at);

alter table public.admin_mfa_sessions enable row level security;
revoke all on public.admin_mfa_sessions from public, anon, authenticated;
grant all on public.admin_mfa_sessions to service_role;

alter table public.email_otp_challenges
  drop constraint if exists email_otp_challenges_purpose_check;

alter table public.email_otp_challenges
  add constraint email_otp_challenges_purpose_check
  check (purpose in ('sign_in', 'signup', 'link', 'booking', 'admin_mfa'));

create or replace function public.update_admin_account_access(
  p_admin_id uuid,
  p_admin_role text,
  p_is_active boolean
)
returns table(profile_id uuid, admin_role text, is_active boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  current_admin_role text;
  current_is_active boolean;
  active_super_admins integer;
begin
  if p_admin_role is not null and p_admin_role not in ('super_admin', 'operations', 'finance') then
    raise exception using errcode = '22023', message = 'invalid_admin_role';
  end if;
  if p_admin_role is null and p_is_active is null then
    raise exception using errcode = '22023', message = 'admin_access_change_required';
  end if;

  perform pg_advisory_xact_lock(hashtext('urban_tanker_admin_account_access')::bigint);

  select profiles.admin_role, coalesce(profiles.is_active, true)
  into current_admin_role, current_is_active
  from public.profiles
  where profiles.id = p_admin_id and profiles.role = 'admin'
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'admin_account_not_found';
  end if;

  if current_admin_role = 'super_admin'
    and current_is_active
    and (coalesce(p_admin_role, current_admin_role) is distinct from 'super_admin' or p_is_active is false) then
    select count(*)::integer
    into active_super_admins
    from public.profiles
    where profiles.role = 'admin'
      and profiles.admin_role = 'super_admin'
      and coalesce(profiles.is_active, true);

    if active_super_admins <= 1 then
      raise exception using errcode = '23514', message = 'last_active_super_admin';
    end if;
  end if;

  return query
  update public.profiles
  set admin_role = coalesce(p_admin_role, profiles.admin_role),
      is_active = coalesce(p_is_active, profiles.is_active)
  where profiles.id = p_admin_id and profiles.role = 'admin'
  returning profiles.id, profiles.admin_role, profiles.is_active;
end;
$$;

revoke execute on function public.update_admin_account_access(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.update_admin_account_access(uuid, text, boolean) to service_role;

create or replace function public.consume_admin_mfa_otp_attempt(p_challenge_id uuid)
returns table(otp_hash text, email text, user_id uuid)
language sql
security definer
set search_path = public
as $$
  update public.email_otp_challenges
  set attempts = attempts + 1
  where id = p_challenge_id
    and purpose = 'admin_mfa'
    and verified_at is null
    and attempts < 5
    and expires_at > now()
  returning email_otp_challenges.otp_hash, email_otp_challenges.email, email_otp_challenges.user_id;
$$;

revoke execute on function public.consume_admin_mfa_otp_attempt(uuid) from public, anon, authenticated;
grant execute on function public.consume_admin_mfa_otp_attempt(uuid) to service_role;
