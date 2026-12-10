create or replace function public.accept_independent_driver_booking(
  p_booking_id uuid,
  p_actor_id uuid,
  p_driver_id uuid
) returns public.bookings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_booking public.bookings;
  next_booking public.bookings;
begin
  perform 1
    from public.drivers
   where id = p_driver_id
     and profile_id = p_actor_id
     and vendor_id is null
     and is_active
     and is_online
     and verification = 'approved'
   for update;
  if not found then raise exception 'DRIVER_NOT_AVAILABLE'; end if;
  if exists (
    select 1
      from public.bookings
     where driver_id = p_driver_id
       and vendor_id is null
       and status in ('accepted', 'en_route', 'arrived')
  ) then
    raise exception 'DRIVER_HAS_ACTIVE_BOOKING';
  end if;

  select * into current_booking
    from public.bookings
   where id = p_booking_id
   for update;
  if not found then raise exception 'BOOKING_NOT_FOUND'; end if;
  if current_booking.status <> 'pending_vendor'
     or current_booking.vendor_id is not null
     or current_booking.driver_id is not null
     or current_booking.created_at < now() - interval '15 seconds' then
    raise exception 'DRIVER_OFFER_UNAVAILABLE';
  end if;

  update public.bookings
     set status = 'accepted',
         driver_id = p_driver_id,
         updated_at = now()
   where id = p_booking_id
   returning * into next_booking;

  insert into public.booking_events (booking_id, actor_id, from_status, to_status)
  values (p_booking_id, p_actor_id, current_booking.status, next_booking.status);

  return next_booking;
end;
$$;

create or replace function public.transition_independent_driver_booking(
  p_booking_id uuid,
  p_actor_id uuid,
  p_driver_id uuid,
  p_next_status public.booking_status
) returns public.bookings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_booking public.bookings;
  next_booking public.bookings;
begin
  perform 1
    from public.drivers
   where id = p_driver_id
     and profile_id = p_actor_id
     and vendor_id is null
     and is_active
     and verification = 'approved'
   for update;
  if not found then raise exception 'DRIVER_NOT_AVAILABLE'; end if;

  select * into current_booking
    from public.bookings
   where id = p_booking_id
     and driver_id = p_driver_id
     and vendor_id is null
   for update;
  if not found then raise exception 'BOOKING_NOT_FOUND'; end if;

  if not (
    (current_booking.status = 'accepted' and p_next_status = 'en_route')
    or (current_booking.status = 'en_route' and p_next_status = 'arrived')
  ) then
    raise exception 'INVALID_DRIVER_TRANSITION';
  end if;

  update public.bookings
     set status = p_next_status,
         delivery_otp_hash = case when p_next_status = 'delivered' then null else delivery_otp_hash end,
         delivery_otp_expires_at = case when p_next_status = 'delivered' then null else delivery_otp_expires_at end,
         updated_at = now()
   where id = p_booking_id
   returning * into next_booking;

  insert into public.booking_events (booking_id, actor_id, from_status, to_status)
  values (p_booking_id, p_actor_id, current_booking.status, next_booking.status);

  return next_booking;
end;
$$;

create or replace function public.complete_independent_driver_booking(
  p_booking_id uuid,
  p_actor_id uuid,
  p_driver_id uuid
) returns public.bookings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_booking public.bookings;
  next_booking public.bookings;
begin
  perform 1
    from public.drivers
   where id = p_driver_id
     and profile_id = p_actor_id
     and vendor_id is null
     and is_active
     and verification = 'approved'
   for update;
  if not found then raise exception 'DRIVER_NOT_AVAILABLE'; end if;

  select * into current_booking
    from public.bookings
   where id = p_booking_id
     and driver_id = p_driver_id
     and vendor_id is null
   for update;
  if not found then raise exception 'BOOKING_NOT_FOUND'; end if;
  if current_booking.status <> 'arrived' then
    raise exception 'INVALID_DRIVER_TRANSITION';
  end if;

  update public.bookings
     set status = 'delivered',
         delivery_otp_hash = null,
         delivery_otp_expires_at = null,
         updated_at = now()
   where id = p_booking_id
   returning * into next_booking;

  insert into public.booking_events (booking_id, actor_id, from_status, to_status)
  values (p_booking_id, p_actor_id, current_booking.status, next_booking.status);

  return next_booking;
end;
$$;

create or replace function public.review_independent_driver(
  p_driver_id uuid,
  p_actor_id uuid,
  p_decision text
) returns public.drivers
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  reviewed_driver public.drivers;
begin
  if p_decision not in ('approved', 'rejected') then
    raise exception 'INVALID_DRIVER_REVIEW';
  end if;
  if not exists (
    select 1 from public.profiles
     where id = p_actor_id and role = 'admin'
  ) then
    raise exception 'ADMIN_REQUIRED';
  end if;

  select * into reviewed_driver
    from public.drivers
   where id = p_driver_id and vendor_id is null
   for update;
  if not found then raise exception 'DRIVER_NOT_FOUND'; end if;

  update public.profiles
     set approval_status = p_decision
   where id = reviewed_driver.profile_id;
  update public.drivers
     set verification = p_decision,
         is_active = p_decision = 'approved',
         is_online = false
   where id = p_driver_id
   returning * into reviewed_driver;

  insert into public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  values (
    p_actor_id,
    'independent_driver_review',
    'driver',
    p_driver_id,
    jsonb_build_object('decision', p_decision)
  );
  return reviewed_driver;
end;
$$;

revoke all on function public.accept_independent_driver_booking(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.accept_independent_driver_booking(uuid, uuid, uuid) to service_role;
revoke all on function public.transition_independent_driver_booking(uuid, uuid, uuid, public.booking_status) from public, anon, authenticated;
grant execute on function public.transition_independent_driver_booking(uuid, uuid, uuid, public.booking_status) to service_role;
revoke all on function public.complete_independent_driver_booking(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.complete_independent_driver_booking(uuid, uuid, uuid) to service_role;
revoke all on function public.review_independent_driver(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.review_independent_driver(uuid, uuid, text) to service_role;
