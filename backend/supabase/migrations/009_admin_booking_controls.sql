alter table public.booking_schedule_changes
  add column if not exists reason text;

create or replace function public.audit_booking_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.status is distinct from new.status then
    insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
    values (
      coalesce(auth.uid(), nullif(current_setting('app.admin_notification_actor_id', true), '')::uuid),
      'booking.status_changed',
      'booking',
      new.id,
      jsonb_build_object('from', old.status, 'to', new.status)
    );
  end if;
  return new;
end;
$$;

create or replace function public.guard_admin_booking_assignment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor_id uuid;
  v_actor_role text;
  v_admin_role text;
  v_reason text;
  v_is_admin boolean;
  v_vendor public.vendors;
  v_vehicle public.vehicles;
  v_driver public.drivers;
begin
  if old.vendor_id is not distinct from new.vendor_id
     and old.vehicle_id is not distinct from new.vehicle_id
     and old.driver_id is not distinct from new.driver_id then
    return new;
  end if;

  v_actor_id := nullif(current_setting('app.admin_notification_actor_id', true), '')::uuid;
  v_reason := nullif(btrim(current_setting('app.admin_notification_assignment_reason', true)), '');
  select role, admin_role into v_actor_role, v_admin_role
  from public.profiles where id = v_actor_id;
  v_is_admin := v_actor_role = 'dispatcher'
    or (v_actor_role = 'admin' and v_admin_role in ('super_admin', 'operations'));

  if v_is_admin then
    if new.vendor_id is null or new.vehicle_id is null or new.driver_id is null then
      raise exception 'ASSIGNMENT_INCOMPLETE';
    end if;
    if (old.vendor_id is not null or old.vehicle_id is not null or old.driver_id is not null)
       and v_reason is null then
      raise exception 'ASSIGNMENT_REASON_REQUIRED';
    end if;
    if v_reason is not null and length(v_reason) > 500 then
      raise exception 'ASSIGNMENT_REASON_INVALID';
    end if;
  end if;

  if new.vehicle_id is not null or new.driver_id is not null then
    if new.vendor_id is null then
      raise exception 'ASSIGNMENT_VENDOR_REQUIRED';
    end if;

    select * into v_vendor from public.vendors
    where id = new.vendor_id for update;
    if not found or v_vendor.verification <> 'approved' or not v_vendor.is_online then
      raise exception 'VENDOR_NOT_AVAILABLE';
    end if;

    if new.vehicle_id is not null then
      select * into v_vehicle from public.vehicles
      where id = new.vehicle_id for update;
      if not found
         or v_vehicle.vendor_id <> new.vendor_id
         or not v_vehicle.is_active
         or v_vehicle.verification <> 'approved'
         or coalesce(v_vehicle.capacity_litres, 0) < coalesce(new.capacity_litres, 0)
         or not (new.service_code = any(v_vehicle.supported_services)) then
        raise exception 'VEHICLE_NOT_ELIGIBLE';
      end if;
      if exists (
        select 1 from public.bookings
        where id <> new.id and vehicle_id = new.vehicle_id
          and status in ('vendor_assigned', 'accepted', 'en_route', 'arrived')
      ) then
        raise exception 'VEHICLE_ALREADY_ASSIGNED';
      end if;
    end if;

    if new.driver_id is not null then
      select * into v_driver from public.drivers
      where id = new.driver_id for update;
      if not found
         or v_driver.vendor_id <> new.vendor_id
         or not v_driver.is_active
         or not v_driver.is_online
         or v_driver.verification <> 'approved' then
        raise exception 'DRIVER_NOT_AVAILABLE';
      end if;
      if exists (
        select 1 from public.bookings
        where id <> new.id and driver_id = new.driver_id
          and status in ('vendor_assigned', 'accepted', 'en_route', 'arrived')
      ) then
        raise exception 'DRIVER_ALREADY_ASSIGNED';
      end if;
    end if;
  end if;

  if v_is_admin then
    insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
    values (
      v_actor_id,
      case
        when old.vendor_id is null and old.vehicle_id is null and old.driver_id is null
          then 'booking.assigned'
        else 'booking.reassigned'
      end,
      'booking',
      new.id,
      jsonb_build_object(
        'previousVendorId', old.vendor_id,
        'previousVehicleId', old.vehicle_id,
        'previousDriverId', old.driver_id,
        'vendorId', new.vendor_id,
        'vehicleId', new.vehicle_id,
        'driverId', new.driver_id,
        'reason', v_reason
      )
    );
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_admin_assignment_guard_trg on public.bookings;
create trigger bookings_admin_assignment_guard_trg
before update of vendor_id, vehicle_id, driver_id on public.bookings
for each row
execute function public.guard_admin_booking_assignment();

create or replace function public.admin_reschedule_booking(
  p_booking_id uuid,
  p_actor_id uuid,
  p_scheduled_for timestamptz,
  p_reason text
) returns public.bookings
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_change_id uuid;
  v_actor text;
  v_old_schedule timestamptz;
begin
  if p_reason is null or length(btrim(p_reason)) < 2 or length(btrim(p_reason)) > 500 then
    raise exception 'RESCHEDULE_REASON_REQUIRED';
  end if;
  if p_scheduled_for is null or p_scheduled_for <= now() then
    raise exception 'RESCHEDULE_TIME_INVALID';
  end if;
  if not exists (
    select 1 from public.profiles
    where id = p_actor_id
      and (role = 'dispatcher' or (role = 'admin' and admin_role in ('super_admin', 'operations')))
  ) then
    raise exception 'ADMIN_ACCESS_REQUIRED';
  end if;

  select * into v_booking from public.bookings
  where id = p_booking_id for update;
  if not found then raise exception 'BOOKING_NOT_FOUND'; end if;
  if v_booking.status not in ('pending_vendor', 'vendor_assigned', 'accepted') then
    raise exception 'BOOKING_CANNOT_BE_RESCHEDULED';
  end if;
  if v_booking.scheduled_for is not distinct from p_scheduled_for then
    return v_booking;
  end if;

  v_old_schedule := v_booking.scheduled_for;
  update public.admin_notification_outbox
  set status = 'cancelled',
      last_error = 'Superseded by booking reschedule',
      failed_at = now(),
      updated_at = now()
  where booking_id = p_booking_id
    and status in ('pending', 'failed')
    and event_type in ('booking.unassigned', 'booking.rescheduled');
  update public.admin_notification_scheduled_checks
  set status = 'cancelled', updated_at = now()
  where booking_id = p_booking_id and status = 'pending';
  update public.bookings
  set scheduled_for = p_scheduled_for, updated_at = now()
  where id = p_booking_id
  returning * into v_booking;

  insert into public.booking_schedule_changes (
    booking_id, actor_id, previous_scheduled_for, scheduled_for, reason
  ) values (
    p_booking_id, p_actor_id, v_old_schedule, p_scheduled_for, btrim(p_reason)
  ) returning id into v_change_id;

  select full_name into v_actor from public.profiles where id = p_actor_id;
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (
    p_actor_id,
    'booking.rescheduled',
    'booking',
    p_booking_id,
    jsonb_build_object(
      'previousScheduledFor', v_old_schedule,
      'scheduledFor', p_scheduled_for,
      'reason', btrim(p_reason)
    )
  );
  perform public.queue_admin_notification_for_booking(
    p_booking_id,
    'booking.rescheduled',
    v_change_id,
    jsonb_build_object(
      'oldSchedule', v_old_schedule,
      'newSchedule', p_scheduled_for,
      'changedBy', coalesce(v_actor, 'Not available'),
      'reason', btrim(p_reason)
    )
  );
  perform public.schedule_admin_unassigned_check(p_booking_id);
  return v_booking;
end;
$$;

revoke all on function public.admin_reschedule_booking(uuid, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.admin_reschedule_booking(uuid, uuid, timestamptz, text)
  to service_role;
