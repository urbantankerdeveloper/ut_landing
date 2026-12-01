alter table public.profiles
  add column if not exists role_version integer not null default 1,
  add column if not exists role_session_version integer not null default 1,
  add column if not exists auth_tokens_revoked_before timestamptz;

update public.profiles
set admin_approval_status = 'approved'
where role = 'admin'
  and is_active is true
  and approval_status = 'approved'
  and admin_approval_status is null;

create table if not exists public.admin_role_feature_sessions (
  id uuid primary key default gen_random_uuid(),
  actor_admin_id uuid not null references public.profiles(id),
  active_role public.user_role not null,
  switched boolean not null,
  client text not null check (client in ('web', 'android', 'ios')),
  device text,
  active_client_key text unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  switch_id uuid,
  constraint admin_role_feature_session_switch_check check (
    (switched and switch_id = id) or (not switched and switch_id is null)
  ),
  constraint admin_role_feature_active_key_check check (active_client_key is null or switched)
);
create index if not exists admin_role_feature_sessions_admin_active_idx
  on public.admin_role_feature_sessions(actor_admin_id, expires_at)
  where revoked_at is null;

create table if not exists public.admin_role_reauth_proofs (
  id uuid primary key default gen_random_uuid(),
  actor_admin_id uuid not null references public.profiles(id),
  purpose text not null check (purpose in ('role-switch', 'role-change', 'role-change-undo')),
  client text not null check (client in ('web', 'android', 'ios')),
  proof_hash text not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists admin_role_reauth_proofs_expiry_idx
  on public.admin_role_reauth_proofs(expires_at);

create table if not exists public.admin_role_feature_audit (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  actor_admin_id uuid references public.profiles(id) on delete set null,
  target_user_id uuid references public.profiles(id) on delete set null,
  from_role public.user_role,
  to_role public.user_role,
  switch_id uuid,
  reason text,
  client text check (client is null or client in ('web', 'android', 'ios')),
  occurred_at timestamptz not null default now(),
  ip text,
  device text,
  outcome text not null check (outcome in ('success', 'denied', 'failed')),
  details jsonb not null default '{}'::jsonb
);
create index if not exists admin_role_feature_audit_actor_time_idx
  on public.admin_role_feature_audit(actor_admin_id, occurred_at desc);
create index if not exists admin_role_feature_audit_target_time_idx
  on public.admin_role_feature_audit(target_user_id, occurred_at desc);

create table if not exists public.admin_role_change_history (
  id uuid primary key default gen_random_uuid(),
  actor_admin_id uuid references public.profiles(id) on delete set null,
  target_user_id uuid not null references public.profiles(id),
  from_role public.user_role not null,
  to_role public.user_role not null,
  reason text not null,
  client text not null check (client in ('web', 'android', 'ios')),
  before_state jsonb not null,
  version_after integer not null,
  created_at timestamptz not null default now(),
  undo_until timestamptz not null,
  undone_at timestamptz
);
create index if not exists admin_role_change_history_target_time_idx
  on public.admin_role_change_history(target_user_id, created_at desc);
create index if not exists admin_role_change_history_undo_idx
  on public.admin_role_change_history(undo_until)
  where undone_at is null;

alter table public.admin_role_feature_sessions enable row level security;
alter table public.admin_role_reauth_proofs enable row level security;
alter table public.admin_role_feature_audit enable row level security;
alter table public.admin_role_change_history enable row level security;
revoke all on public.admin_role_feature_sessions, public.admin_role_reauth_proofs,
  public.admin_role_feature_audit, public.admin_role_change_history
  from public, anon, authenticated;
grant all on public.admin_role_feature_sessions, public.admin_role_reauth_proofs,
  public.admin_role_feature_audit, public.admin_role_change_history
  to service_role;

create or replace function public.create_admin_role_feature_session(
  p_session_id uuid,
  p_actor_admin_id uuid,
  p_active_role public.user_role,
  p_switched boolean,
  p_client text,
  p_device text,
  p_expires_at timestamptz
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  active_key text;
begin
  if p_client not in ('web', 'android', 'ios') then
    raise exception 'INVALID_REQUEST';
  end if;
  active_key := case when p_switched then p_actor_admin_id::text || ':' || p_client else null end;
  if p_switched then
    perform pg_advisory_xact_lock(hashtext(active_key)::bigint);
    update public.admin_role_feature_sessions
    set revoked_at = now(), active_client_key = null
    where actor_admin_id = p_actor_admin_id
      and client = p_client
      and switched is true
      and revoked_at is null
      and expires_at <= now();
    if exists (
      select 1 from public.admin_role_feature_sessions
      where active_client_key = active_key and revoked_at is null
    ) then
      raise exception 'ROLE_SWITCH_ALREADY_ACTIVE';
    end if;
  end if;
  insert into public.admin_role_feature_sessions(
    id, actor_admin_id, active_role, switched, client, device, active_client_key,
    expires_at, switch_id
  ) values (
    p_session_id, p_actor_admin_id, p_active_role, p_switched, p_client, p_device,
    active_key, p_expires_at, case when p_switched then p_session_id else null end
  );
  return p_session_id;
end;
$$;
revoke all on function public.create_admin_role_feature_session(uuid, uuid, public.user_role, boolean, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.create_admin_role_feature_session(uuid, uuid, public.user_role, boolean, text, text, timestamptz)
  to service_role;

create or replace function public.consume_admin_role_reauth_proof(
  p_actor_admin_id uuid,
  p_purpose text,
  p_client text,
  p_proof_hash text
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  consumed_id uuid;
begin
  update public.admin_role_reauth_proofs
  set consumed_at = now()
  where proof_hash = p_proof_hash
    and actor_admin_id = p_actor_admin_id
    and purpose = p_purpose
    and client = p_client
    and consumed_at is null
    and expires_at > now()
  returning id into consumed_id;
  return consumed_id is not null;
end;
$$;
revoke all on function public.consume_admin_role_reauth_proof(uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function public.consume_admin_role_reauth_proof(uuid, text, text, text)
  to service_role;

create or replace function public.revoke_admin_role_feature_sessions(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.profiles
  set role_session_version = role_session_version + 1
  where id = p_user_id;
  if not found then return false; end if;
  update public.admin_role_feature_sessions
  set revoked_at = now(), active_client_key = null
  where actor_admin_id = p_user_id and revoked_at is null;
  return true;
end;
$$;
revoke all on function public.revoke_admin_role_feature_sessions(uuid)
  from public, anon, authenticated;
grant execute on function public.revoke_admin_role_feature_sessions(uuid)
  to service_role;

create or replace function public.admin_change_user_role(
  p_actor_admin_id uuid,
  p_target_user_id uuid,
  p_new_role text,
  p_reason text,
  p_client text,
  p_ip text,
  p_device text,
  p_identity_confirmation text,
  p_expected_version integer
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  actor public.profiles;
  target public.profiles;
  change_id uuid;
  before_snapshot jsonb;
  next_version integer;
  vendor_ids uuid[];
  created_vendor_id uuid;
  active_admin_count integer;
begin
  perform pg_advisory_xact_lock(hashtext('urban_tanker_admin_role_change')::bigint);
  if p_new_role not in ('customer', 'vendor', 'dispatcher', 'admin')
     or p_new_role is null
     or length(btrim(coalesce(p_reason, ''))) < 3
     or length(btrim(p_reason)) > 1000
     or p_client not in ('web', 'android', 'ios') then
    raise exception 'INVALID_REQUEST';
  end if;
  if p_actor_admin_id = p_target_user_id then
    raise exception 'SELF_ROLE_CHANGE_BLOCKED';
  end if;

  select * into actor from public.profiles where id = p_actor_admin_id for update;
  if not found or actor.role <> 'admin' or actor.is_active is not true
     or actor.admin_approval_status <> 'approved'
     or actor.approval_status <> 'approved' then
    raise exception 'ADMIN_REQUIRED';
  end if;

  select * into target from public.profiles where id = p_target_user_id for update;
  if not found then raise exception 'USER_NOT_FOUND'; end if;
  if target.role_version <> p_expected_version then raise exception 'ROLE_CHANGE_CONFLICT'; end if;
  if target.role::text = p_new_role then raise exception 'ROLE_CHANGE_CONFLICT'; end if;

  if (target.role = 'admin' or p_new_role = 'admin') then
    perform 1 from public.profiles
    where role = 'admin' and is_active is true
      and approval_status = 'approved'
      and admin_approval_status = 'approved'
    order by id for update;
  end if;

  if (target.role = 'admin' or p_new_role = 'admin')
     and lower(regexp_replace(btrim(coalesce(p_identity_confirmation, '')), '\s+', ' ', 'g'))
       <> lower(regexp_replace(btrim(target.full_name), '\s+', ' ', 'g'))
     and regexp_replace(coalesce(p_identity_confirmation, ''), '\s+', '', 'g')
       <> regexp_replace(coalesce(target.phone_e164, ''), '\s+', '', 'g') then
    raise exception 'IDENTITY_CONFIRMATION_REQUIRED';
  end if;

  if exists (
    select 1 from public.bookings b
    where b.customer_id = p_target_user_id
      and b.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.bookings b
    join public.vendors v on v.id = b.vendor_id
    where v.owner_profile_id = p_target_user_id
      and b.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.orders o
    where o.customer_id = p_target_user_id
      and o.status not in ('completed', 'cancelled')
  ) or exists (
    select 1 from public.order_fulfilments f
    join public.orders o on o.id = f.order_id
    where o.customer_id = p_target_user_id
      and f.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.order_fulfilments f
    join public.vendors v on v.id = f.vendor_id
    where v.owner_profile_id = p_target_user_id
      and f.status not in ('delivered', 'cancelled')
  ) then
    raise exception 'OPEN_ORDERS_BLOCK';
  end if;

  if exists (
    select 1 from public.payments p
    left join public.bookings b on b.id = p.booking_id
    left join public.vendors v on v.id = b.vendor_id
    where (b.customer_id = p_target_user_id or v.owner_profile_id = p_target_user_id)
      and lower(p.status) not in ('paid', 'captured', 'succeeded', 'refunded', 'failed', 'cancelled')
  ) or exists (
    select 1 from public.booking_checkouts c
    where c.customer_id = p_target_user_id
      and c.status in ('awaiting_payment', 'order_created')
  ) then
    raise exception 'OPEN_ORDERS_BLOCK';
  end if;

  if target.role = 'admin' and p_new_role <> 'admin'
     and target.is_active is true
     and target.admin_approval_status = 'approved' then
    select count(*) into active_admin_count from public.profiles
    where role = 'admin' and is_active is true
      and approval_status = 'approved'
      and admin_approval_status = 'approved';
    if active_admin_count <= 1 then raise exception 'LAST_ADMIN_PROTECTED'; end if;
  end if;

  select coalesce(array_agg(id), '{}'::uuid[]) into vendor_ids
  from public.vendors where owner_profile_id = p_target_user_id;
  select jsonb_build_object(
    'profile', jsonb_build_object(
      'role', target.role,
      'approval_status', target.approval_status,
      'admin_approval_status', target.admin_approval_status,
      'is_active', target.is_active
    ),
    'vendors', coalesce((
      select jsonb_agg(jsonb_build_object('id', id, 'verification', verification, 'is_online', is_online))
      from public.vendors where owner_profile_id = p_target_user_id
    ), '[]'::jsonb),
    'drivers', coalesce((
      select jsonb_agg(jsonb_build_object('id', d.id, 'verification', d.verification, 'is_active', d.is_active))
      from public.drivers d where d.vendor_id = any(vendor_ids)
    ), '[]'::jsonb),
    'vehicles', coalesce((
      select jsonb_agg(jsonb_build_object('id', v.id, 'verification', v.verification, 'is_active', v.is_active))
      from public.vehicles v where v.vendor_id = any(vendor_ids)
    ), '[]'::jsonb)
  ) into before_snapshot;

  if cardinality(vendor_ids) > 0 then
    update public.vendors set is_online = false, verification = 'inactive'
    where id = any(vendor_ids);
    update public.drivers set is_active = false, verification = 'inactive'
    where vendor_id = any(vendor_ids);
    update public.vehicles set is_active = false, verification = 'inactive'
    where vendor_id = any(vendor_ids);
  end if;

  update public.profiles
  set role = p_new_role::public.user_role,
      approval_status = case when p_new_role = 'customer' then 'approved' else 'pending' end,
      admin_approval_status = case when p_new_role = 'admin' then 'pending' else null end,
      role_version = role_version + 1,
      role_session_version = role_session_version + 1,
      auth_tokens_revoked_before = now()
  where id = p_target_user_id
  returning role_version into next_version;

  if p_new_role = 'vendor' then
    if exists (select 1 from public.vendors where owner_profile_id = p_target_user_id) then
      update public.vendors
      set verification = 'pending', is_online = false
      where owner_profile_id = p_target_user_id;
    else
      insert into public.vendors(owner_profile_id, business_name, phone_e164, service_zone, verification)
      values (p_target_user_id, target.full_name, coalesce(target.phone_e164, ''), 'Pending review', 'pending')
      returning id into created_vendor_id;
      before_snapshot := jsonb_set(
        before_snapshot,
        '{createdVendorIds}',
        to_jsonb(array[created_vendor_id]),
        true
      );
    end if;
  end if;

  insert into public.admin_role_change_history(
    actor_admin_id, target_user_id, from_role, to_role, reason, client,
    before_state, version_after, undo_until
  ) values (
    p_actor_admin_id, p_target_user_id, target.role, p_new_role::public.user_role,
    btrim(p_reason), p_client, before_snapshot, next_version, now() + interval '24 hours'
  ) returning id into change_id;

  insert into public.admin_role_feature_audit(
    action, actor_admin_id, target_user_id, from_role, to_role, reason,
    client, ip, device, outcome, details
  ) values (
    'role-change', p_actor_admin_id, p_target_user_id, target.role,
    p_new_role::public.user_role, btrim(p_reason), p_client, p_ip, p_device,
    'success', jsonb_build_object('changeId', change_id, 'version', next_version)
  );
  insert into public.notifications(recipient_id, event_type, title, payload)
  values (
    p_target_user_id, 'account_role_changed', 'Your account role was updated',
    jsonb_build_object('role', p_new_role, 'requiresSignIn', true)
  );
  if target.role = 'admin' or p_new_role = 'admin' then
    insert into public.notifications(recipient_id, event_type, title, payload)
    select id, 'admin_role_changed', 'An administrator role changed',
      jsonb_build_object('targetUserId', p_target_user_id, 'fromRole', target.role, 'toRole', p_new_role)
    from public.profiles
    where role = 'admin' and is_active is true and admin_approval_status = 'approved'
      and id <> p_actor_admin_id and id <> p_target_user_id;
  end if;

  delete from auth.sessions where user_id = p_target_user_id;
  update public.admin_role_feature_sessions set revoked_at = now(), active_client_key = null
  where actor_admin_id = p_target_user_id and revoked_at is null;

  return jsonb_build_object(
    'changeId', change_id, 'userId', p_target_user_id,
    'fromRole', target.role, 'toRole', p_new_role,
    'undoUntil', (now() + interval '24 hours'), 'version', next_version,
    'approvalStatus', case when p_new_role = 'customer' then 'approved' else 'pending' end
  );
end;
$$;
revoke all on function public.admin_change_user_role(uuid, uuid, text, text, text, text, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.admin_change_user_role(uuid, uuid, text, text, text, text, text, text, integer)
  to service_role;

create or replace function public.admin_undo_user_role_change(
  p_actor_admin_id uuid,
  p_change_id uuid,
  p_client text,
  p_ip text,
  p_device text,
  p_expected_version integer,
  p_identity_confirmation text
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  actor public.profiles;
  history public.admin_role_change_history;
  target public.profiles;
  item jsonb;
  next_version integer;
  active_admin_count integer;
begin
  perform pg_advisory_xact_lock(hashtext('urban_tanker_admin_role_change')::bigint);
  select * into actor from public.profiles where id = p_actor_admin_id for update;
  if not found or actor.role <> 'admin' or actor.is_active is not true
     or actor.admin_approval_status <> 'approved'
     or actor.approval_status <> 'approved' then
    raise exception 'ADMIN_REQUIRED';
  end if;
  select * into history from public.admin_role_change_history
  where id = p_change_id for update;
  if not found then raise exception 'ROLE_CHANGE_NOT_FOUND'; end if;
  if history.undone_at is not null then raise exception 'ROLE_CHANGE_CONFLICT'; end if;
  if history.undo_until <= now() then raise exception 'UNDO_WINDOW_EXPIRED'; end if;

  select * into target from public.profiles where id = history.target_user_id for update;
  if not found then raise exception 'USER_NOT_FOUND'; end if;
  if p_actor_admin_id = target.id then raise exception 'SELF_ROLE_CHANGE_BLOCKED'; end if;
  if target.role_version <> p_expected_version
     or target.role::text <> history.to_role::text then
    raise exception 'ROLE_CHANGE_CONFLICT';
  end if;
  if (target.role = 'admin' or history.from_role = 'admin')
     and lower(regexp_replace(btrim(coalesce(p_identity_confirmation, '')), '\s+', ' ', 'g'))
       <> lower(regexp_replace(btrim(target.full_name), '\s+', ' ', 'g'))
     and regexp_replace(coalesce(p_identity_confirmation, ''), '\s+', '', 'g')
       <> regexp_replace(coalesce(target.phone_e164, ''), '\s+', '', 'g') then
    raise exception 'IDENTITY_CONFIRMATION_REQUIRED';
  end if;
  if exists (
    select 1 from public.bookings b
    where b.customer_id = target.id and b.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.bookings b
    join public.vendors v on v.id = b.vendor_id
    where v.owner_profile_id = target.id
      and b.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.orders o
    where o.customer_id = target.id and o.status not in ('completed', 'cancelled')
  ) or exists (
    select 1 from public.order_fulfilments f
    join public.orders o on o.id = f.order_id
    where o.customer_id = target.id and f.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.order_fulfilments f
    join public.vendors v on v.id = f.vendor_id
    where v.owner_profile_id = target.id and f.status not in ('delivered', 'cancelled')
  ) or exists (
    select 1 from public.payments p
    left join public.bookings b on b.id = p.booking_id
    left join public.vendors v on v.id = b.vendor_id
    where (b.customer_id = target.id or v.owner_profile_id = target.id)
      and lower(p.status) not in ('paid', 'captured', 'succeeded', 'refunded', 'failed', 'cancelled')
  ) or exists (
    select 1 from public.booking_checkouts c
    where c.customer_id = target.id and c.status in ('awaiting_payment', 'order_created')
  ) then
    raise exception 'OPEN_ORDERS_BLOCK';
  end if;

  if target.role = 'admin' then
    perform 1 from public.profiles where role = 'admin' and is_active is true
      and approval_status = 'approved' and admin_approval_status = 'approved'
      order by id for update;
  end if;
  if target.role = 'admin' and history.from_role <> 'admin'
     and target.is_active is true and target.admin_approval_status = 'approved' then
    select count(*) into active_admin_count from public.profiles
    where role = 'admin' and is_active is true
      and approval_status = 'approved' and admin_approval_status = 'approved';
    if active_admin_count <= 1 then raise exception 'LAST_ADMIN_PROTECTED'; end if;
  end if;

  update public.profiles
  set role = history.from_role,
      approval_status = history.before_state #>> '{profile,approval_status}',
      admin_approval_status = history.before_state #>> '{profile,admin_approval_status}',
      is_active = coalesce((history.before_state #>> '{profile,is_active}')::boolean, true),
      role_version = role_version + 1,
      role_session_version = role_session_version + 1,
      auth_tokens_revoked_before = now()
  where id = target.id
  returning role_version into next_version;

  for item in select value from jsonb_array_elements(history.before_state->'vendors') loop
    update public.vendors set verification = item->>'verification',
      is_online = coalesce((item->>'is_online')::boolean, false)
    where id = (item->>'id')::uuid;
  end loop;
  for item in select value from jsonb_array_elements(history.before_state->'drivers') loop
    update public.drivers set verification = item->>'verification',
      is_active = coalesce((item->>'is_active')::boolean, false)
    where id = (item->>'id')::uuid;
  end loop;
  for item in select value from jsonb_array_elements(history.before_state->'vehicles') loop
    update public.vehicles set verification = item->>'verification',
      is_active = coalesce((item->>'is_active')::boolean, false)
    where id = (item->>'id')::uuid;
  end loop;
  for item in select value from jsonb_array_elements(
    coalesce(history.before_state->'createdVendorIds', '[]'::jsonb)
  ) loop
    update public.vendors set verification = 'inactive', is_online = false
    where id = (item #>> '{}')::uuid;
    update public.drivers set is_active = false, verification = 'inactive'
    where vendor_id = (item #>> '{}')::uuid;
    update public.vehicles set is_active = false, verification = 'inactive'
    where vendor_id = (item #>> '{}')::uuid;
  end loop;

  update public.admin_role_change_history set undone_at = now() where id = history.id;
  insert into public.admin_role_feature_audit(
    action, actor_admin_id, target_user_id, from_role, to_role, reason,
    client, ip, device, outcome, details
  ) values (
    'role-change-undo', p_actor_admin_id, target.id, target.role,
    history.from_role, 'Undo role change', p_client, p_ip, p_device,
    'success', jsonb_build_object('changeId', history.id, 'version', next_version)
  );
  insert into public.notifications(recipient_id, event_type, title, payload)
  values (
    target.id, 'account_role_changed', 'Your account role was updated',
    jsonb_build_object('role', history.from_role, 'requiresSignIn', true)
  );
  if target.role = 'admin' or history.from_role = 'admin' then
    insert into public.notifications(recipient_id, event_type, title, payload)
    select id, 'admin_role_changed', 'An administrator role changed',
      jsonb_build_object('targetUserId', target.id, 'fromRole', target.role, 'toRole', history.from_role)
    from public.profiles
    where role = 'admin' and is_active is true
      and approval_status = 'approved' and admin_approval_status = 'approved'
      and id <> p_actor_admin_id and id <> target.id;
  end if;
  delete from auth.sessions where user_id = target.id;
  update public.admin_role_feature_sessions set revoked_at = now(), active_client_key = null
  where actor_admin_id = target.id and revoked_at is null;

  return jsonb_build_object(
    'changeId', history.id, 'userId', target.id,
    'fromRole', target.role, 'toRole', history.from_role,
    'undone', true, 'version', next_version,
    'approvalStatus', history.before_state #>> '{profile,approval_status}'
  );
end;
$$;
revoke all on function public.admin_undo_user_role_change(uuid, uuid, text, text, text, integer, text)
  from public, anon, authenticated;
grant execute on function public.admin_undo_user_role_change(uuid, uuid, text, text, text, integer, text)
  to service_role;

create or replace function public.reject_admin_role_audit_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'ADMIN_ROLE_AUDIT_IS_APPEND_ONLY';
end;
$$;
create trigger admin_role_feature_audit_append_only
before update or delete on public.admin_role_feature_audit
for each row execute function public.reject_admin_role_audit_mutation();
