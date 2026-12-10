alter type public.user_role add value if not exists 'super_admin';
alter type public.user_role add value if not exists 'ops';
alter type public.user_role add value if not exists 'finance';

create table if not exists public.booking_drafts (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles(id) on delete cascade,
  draft jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(customer_id)
);

create table if not exists public.price_drafts (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references public.profiles(id) on delete cascade,
  service_id uuid not null references public.service_catalog(id) on delete cascade,
  new_price_paise integer not null check (new_price_paise >= 0),
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(admin_id, service_id)
);

create table if not exists public.price_publish_history (
  id uuid primary key default gen_random_uuid(),
  published_by uuid references public.profiles(id) on delete set null,
  changes jsonb not null default '[]'::jsonb,
  published_at timestamptz not null default now()
);

create table if not exists public.delivery_otps (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  otp_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  verified_at timestamptz,
  resend_available_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.booking_addresses (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid references public.bookings(id) on delete cascade,
  customer_id uuid references public.profiles(id) on delete set null,
  label text,
  address_text text not null,
  city text,
  pincode text,
  latitude numeric(9,6),
  longitude numeric(9,6),
  site_type text,
  created_at timestamptz not null default now()
);

create table if not exists public.activity_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  booking_id uuid references public.bookings(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.delivery_issues (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  customer_id uuid references public.profiles(id) on delete set null,
  issue_type text not null,
  message text,
  status text not null default 'open',
  created_at timestamptz not null default now()
);

create table if not exists public.company_settings (
  id smallint primary key default 1 check (id = 1),
  name text not null default 'Urban Tanker',
  support_phone text not null default '+91 1800 123 4567',
  settings jsonb not null default '{}'::jsonb,
  updated_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now()
);

create or replace function public.publish_price_drafts(p_admin_id uuid)
returns integer
language plpgsql
security definer
as $$
declare
  v_count integer;
  v_changes jsonb;
begin
  select count(*) into v_count
  from public.price_drafts
  where admin_id = p_admin_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'service_id', d.service_id,
    'old_price_paise', s.base_price_paise,
    'new_price_paise', d.new_price_paise,
    'config', d.config
  )), '[]'::jsonb)
  into v_changes
  from public.price_drafts d
  join public.service_catalog s on s.id = d.service_id
  where d.admin_id = p_admin_id;

  update public.service_catalog s
  set base_price_paise = d.new_price_paise,
      config = d.config,
      updated_by = p_admin_id
  from public.price_drafts d
  where d.admin_id = p_admin_id
    and d.service_id = s.id;

  if v_count > 0 then
    insert into public.price_publish_history(published_by, changes)
    values (p_admin_id, v_changes);
  end if;

  delete from public.price_drafts where admin_id = p_admin_id;
  return v_count;
end;
$$;
