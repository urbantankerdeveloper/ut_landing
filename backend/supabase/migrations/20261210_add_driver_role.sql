alter type public.user_role add value if not exists 'driver';

alter table public.drivers
  alter column vendor_id drop not null;

alter table public.drivers
  add column if not exists profile_id uuid references public.profiles(id) on delete cascade,
  add column if not exists is_online boolean not null default false,
  add column if not exists location_updated_at timestamptz;

create unique index if not exists drivers_profile_id_unique_idx
  on public.drivers(profile_id)
  where profile_id is not null;

create index if not exists independent_drivers_available_idx
  on public.drivers(is_online, created_at)
  where vendor_id is null and is_active = true and verification = 'approved';
