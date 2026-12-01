create or replace function public.transition_booking(
  p_booking_id uuid,
  p_actor_id uuid,
  p_next_status public.booking_status,
  p_vendor_id uuid default null,
  p_vehicle_id uuid default null,
  p_driver_id uuid default null,
  p_cancellation_reason text default null
) returns public.bookings
language plpgsql
security definer
set search_path = public
as $$
declare
  current_booking public.bookings;
  next_booking public.bookings;
  is_operations_reassignment boolean;
begin
  if p_next_status = 'cancelled'
     and (p_cancellation_reason is null
       or length(btrim(p_cancellation_reason)) < 2
       or length(btrim(p_cancellation_reason)) > 500) then
    raise exception 'CANCELLATION_REASON_REQUIRED';
  end if;

  select * into current_booking
  from public.bookings
  where id = p_booking_id
  for update;

  if not found then
    raise exception 'BOOKING_NOT_FOUND';
  end if;

  is_operations_reassignment :=
    current_booking.status = 'cancelled'
    and p_next_status = 'vendor_assigned'
    and exists (
      select 1
      from public.profiles
      where id = p_actor_id
        and role in ('admin', 'dispatcher')
    );

  if p_next_status = 'cancelled'
     and p_actor_id = current_booking.customer_id
     and current_booking.status not in ('pending_vendor', 'vendor_assigned') then
    raise exception 'CUSTOMER_CANCELLATION_WINDOW_CLOSED';
  end if;

  if p_vendor_id is not null
     and current_booking.vendor_id is not null
     and current_booking.vendor_id <> p_vendor_id
     and not is_operations_reassignment then
    raise exception 'BOOKING_VENDOR_MISMATCH';
  end if;

  if p_vendor_id is not null and not exists (
    select 1 from public.vendors
    where id = p_vendor_id and verification = 'approved'
  ) then
    raise exception 'VENDOR_NOT_APPROVED';
  end if;

  if p_vehicle_id is not null and not exists (
    select 1 from public.vehicles
    where id = p_vehicle_id
      and vendor_id = coalesce(p_vendor_id, current_booking.vendor_id)
      and is_active
      and verification = 'approved'
  ) then
    raise exception 'VEHICLE_NOT_APPROVED';
  end if;

  if p_driver_id is not null and not exists (
    select 1 from public.drivers
    where id = p_driver_id
      and vendor_id = coalesce(p_vendor_id, current_booking.vendor_id)
      and is_active
      and verification = 'approved'
  ) then
    raise exception 'DRIVER_NOT_APPROVED';
  end if;

  if not (
    (current_booking.status = 'pending_vendor' and p_next_status in ('vendor_assigned', 'accepted', 'cancelled')) or
    (current_booking.status = 'vendor_assigned' and p_next_status in ('accepted', 'cancelled')) or
    (current_booking.status = 'accepted' and p_next_status in ('en_route', 'cancelled')) or
    (current_booking.status = 'en_route' and p_next_status = 'arrived') or
    (current_booking.status = 'arrived' and p_next_status = 'delivered') or
    is_operations_reassignment
  ) then
    raise exception 'INVALID_BOOKING_TRANSITION';
  end if;

  update public.bookings
  set status = p_next_status,
      cancellation_reason = case
        when p_next_status = 'cancelled' then btrim(p_cancellation_reason)
        when is_operations_reassignment then null
        else cancellation_reason
      end,
      vendor_id = coalesce(p_vendor_id, vendor_id),
      vehicle_id = case
        when is_operations_reassignment
          and p_vendor_id is not null
          and current_booking.vendor_id is distinct from p_vendor_id
        then p_vehicle_id
        else coalesce(p_vehicle_id, vehicle_id)
      end,
      driver_id = case
        when is_operations_reassignment
          and p_vendor_id is not null
          and current_booking.vendor_id is distinct from p_vendor_id
        then p_driver_id
        else coalesce(p_driver_id, driver_id)
      end,
      delivery_otp_hash = case when is_operations_reassignment then null else delivery_otp_hash end,
      delivery_otp_expires_at = case when is_operations_reassignment then null else delivery_otp_expires_at end,
      delivery_otp_sms_sent = case when is_operations_reassignment then null else delivery_otp_sms_sent end,
      updated_at = now()
  where id = p_booking_id
  returning * into next_booking;

  insert into public.booking_events (booking_id, actor_id, from_status, to_status)
  values (p_booking_id, p_actor_id, current_booking.status, p_next_status);

  return next_booking;
end;
$$;

revoke all on function public.transition_booking(uuid, uuid, public.booking_status, uuid, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.transition_booking(uuid, uuid, public.booking_status, uuid, uuid, uuid, text)
  to service_role;
