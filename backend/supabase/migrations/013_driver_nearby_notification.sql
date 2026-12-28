alter table public.bookings
  add column if not exists driver_nearby_notified_at timestamptz;
