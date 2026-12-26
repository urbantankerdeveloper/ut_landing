create table if not exists public.driver_order_issues (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  driver_id uuid not null references public.drivers(id) on delete cascade,
  category text not null check (
    category in (
      'gate_access',
      'customer_unreachable',
      'incorrect_address',
      'safety_concern',
      'vehicle_breakdown',
      'other'
    )
  ),
  details text not null check (length(btrim(details)) between 2 and 500),
  status text not null default 'open'
    check (status in ('open', 'in_review', 'resolved')),
  created_at timestamptz not null default now()
);

create index if not exists driver_order_issues_open_idx
  on public.driver_order_issues (status, created_at desc);

create index if not exists driver_order_issues_booking_idx
  on public.driver_order_issues (booking_id, created_at desc);

alter table public.driver_order_issues enable row level security;
revoke all on public.driver_order_issues from public, anon, authenticated;
grant all on public.driver_order_issues to service_role;
