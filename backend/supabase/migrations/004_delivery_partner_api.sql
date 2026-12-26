alter type public.user_role add value if not exists 'driver';

alter table public.drivers
  add column if not exists auth_user_id uuid references public.profiles(id) on delete set null,
  add column if not exists is_online boolean not null default false;

create unique index if not exists drivers_auth_user_id_uidx
  on public.drivers (auth_user_id)
  where auth_user_id is not null;

create index if not exists drivers_vendor_online_idx
  on public.drivers (vendor_id, is_online)
  where is_active and verification = 'approved';

create table if not exists public.driver_order_offers (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  driver_id uuid not null references public.drivers(id) on delete cascade,
  status text not null default 'offered'
    check (status in ('offered', 'accepted', 'declined', 'expired', 'taken')),
  expires_at timestamptz not null,
  rejection_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (booking_id, driver_id),
  check (
    (status = 'declined' and rejection_reason is not null
      and length(btrim(rejection_reason)) between 2 and 500)
    or (status <> 'declined' and rejection_reason is null)
  )
);

create index if not exists driver_order_offers_active_idx
  on public.driver_order_offers (driver_id, expires_at)
  where status = 'offered';

alter table public.driver_order_offers enable row level security;
revoke all on public.driver_order_offers from public, anon, authenticated;
grant all on public.driver_order_offers to service_role;

create or replace function public.accept_driver_order_offer(
  p_offer_id uuid,
  p_driver_id uuid,
  p_actor_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  current_offer public.driver_order_offers;
  current_driver public.drivers;
  current_booking public.bookings;
  accepted_booking public.bookings;
begin
  select * into current_offer
  from public.driver_order_offers
  where id = p_offer_id and driver_id = p_driver_id
  for update;

  if not found then
    return jsonb_build_object('accepted', false, 'reason', 'not_found');
  end if;

  select * into current_driver
  from public.drivers
  where id = p_driver_id and auth_user_id = p_actor_id
    and is_active and verification = 'approved' and is_online
  for update;

  if not found then
    return jsonb_build_object('accepted', false, 'reason', 'driver_unavailable');
  end if;

  select * into current_booking
  from public.bookings
  where id = current_offer.booking_id
  for update;

  if not found then
    return jsonb_build_object('accepted', false, 'reason', 'not_found');
  end if;

  if current_offer.status = 'accepted'
     and current_booking.driver_id = p_driver_id
     and current_booking.status = 'accepted' then
    return jsonb_build_object(
      'accepted', true,
      'idempotent', true,
      'bookingId', current_booking.id,
      'reference', current_booking.reference,
      'customerId', current_booking.customer_id
    );
  end if;

  if current_offer.status <> 'offered' or current_offer.expires_at <= now() then
    if current_offer.status = 'offered' then
      update public.driver_order_offers
      set status = 'expired', updated_at = now()
      where id = current_offer.id;
    end if;
    return jsonb_build_object('accepted', false, 'reason', 'expired');
  end if;

  if current_booking.vendor_id is distinct from current_driver.vendor_id
     or current_booking.status <> 'vendor_assigned'
     or current_booking.driver_id is not null then
    update public.driver_order_offers
    set status = 'taken', updated_at = now()
    where id = current_offer.id;
    return jsonb_build_object('accepted', false, 'reason', 'taken');
  end if;

  accepted_booking := public.transition_booking(
    current_booking.id,
    p_actor_id,
    'accepted',
    p_driver_id => p_driver_id
  );

  update public.driver_order_offers
  set status = 'accepted', updated_at = now()
  where id = current_offer.id;

  update public.driver_order_offers
  set status = 'taken', updated_at = now()
  where booking_id = current_booking.id
    and id <> current_offer.id
    and status = 'offered';

  return jsonb_build_object(
    'accepted', true,
    'idempotent', false,
    'bookingId', accepted_booking.id,
    'reference', accepted_booking.reference,
    'customerId', accepted_booking.customer_id
  );
end;
$$;

revoke all on function public.accept_driver_order_offer(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.accept_driver_order_offer(uuid, uuid, uuid)
  to service_role;
