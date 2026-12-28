alter table public.admin_notification_outbox
  drop constraint if exists admin_notification_outbox_event_type_check,
  drop constraint if exists admin_notification_outbox_status_check,
  drop constraint if exists admin_notification_outbox_booking_id_event_type_channel_key;

alter table public.admin_notification_outbox
  add column if not exists source_change_id uuid;

update public.admin_notification_outbox
set source_change_id = id
where source_change_id is null;

alter table public.admin_notification_outbox
  alter column source_change_id set not null;

update public.admin_notification_outbox
set status = 'cancelled',
    last_error = 'Replaced by recipient-specific outbox rows during migration',
    failed_at = now(),
    idempotency_key = 'legacy:' || id::text
where recipient in ('configured-admin-emails', 'configured-admin-whatsapp-numbers')
  and status in ('pending', 'failed', 'sending');

drop function if exists public.queue_admin_notification_for_booking(uuid, text);
drop function if exists public.queue_admin_notification(uuid, text, jsonb);

alter table public.admin_notification_outbox
  add constraint admin_notification_outbox_event_type_check
    check (event_type in (
      'booking.confirmed',
      'booking.partner_assigned',
      'booking.dispatched',
      'booking.cancelled',
      'booking.reassigned',
      'booking.rescheduled',
      'partner.rejected',
      'booking.unassigned',
      'trip.breakdown',
      'trip.access_issue',
      'booking.delivered',
      'payment.failed',
      'refund.updated'
    )),
  add constraint admin_notification_outbox_status_check
    check (status in ('pending', 'sending', 'sent', 'failed', 'permanent_failed', 'cancelled')),
  add constraint admin_notification_outbox_event_source_channel_recipient_key
    unique (event_type, source_change_id, channel, recipient);

create table if not exists public.admin_notification_recipients (
  channel text not null check (channel in ('email', 'whatsapp')),
  recipient text not null,
  created_at timestamptz not null default now(),
  primary key (channel, recipient)
);

insert into public.admin_notification_recipients (channel, recipient)
values ('email', 'maneesh@urbantanker.com'), ('whatsapp', '+918220015521')
on conflict do nothing;

alter table public.admin_notification_recipients enable row level security;
revoke all on public.admin_notification_recipients from public, anon, authenticated;
grant all on public.admin_notification_recipients to service_role;

create table if not exists public.admin_notification_settings (
  id smallint primary key check (id = 1),
  unassigned_alert_minutes integer not null check (unassigned_alert_minutes between 1 and 10080),
  updated_at timestamptz not null default now()
);

insert into public.admin_notification_settings (id, unassigned_alert_minutes)
values (1, 10)
on conflict (id) do nothing;

alter table public.admin_notification_settings enable row level security;
revoke all on public.admin_notification_settings from public, anon, authenticated;
grant all on public.admin_notification_settings to service_role;

create table if not exists public.booking_assignment_changes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  previous_vendor_id uuid references public.vendors(id) on delete set null,
  previous_driver_id uuid references public.drivers(id) on delete set null,
  previous_vehicle_id uuid references public.vehicles(id) on delete set null,
  vendor_id uuid references public.vendors(id) on delete set null,
  driver_id uuid references public.drivers(id) on delete set null,
  vehicle_id uuid references public.vehicles(id) on delete set null,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists booking_assignment_changes_booking_idx
  on public.booking_assignment_changes (booking_id, created_at desc);

alter table public.booking_assignment_changes enable row level security;
revoke all on public.booking_assignment_changes from public, anon, authenticated;
grant all on public.booking_assignment_changes to service_role;

create table if not exists public.booking_schedule_changes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  previous_scheduled_for timestamptz,
  scheduled_for timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists booking_schedule_changes_booking_idx
  on public.booking_schedule_changes (booking_id, created_at desc);

alter table public.booking_schedule_changes enable row level security;
revoke all on public.booking_schedule_changes from public, anon, authenticated;
grant all on public.booking_schedule_changes to service_role;

create table if not exists public.admin_payment_failure_events (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments(id) on delete cascade,
  booking_id uuid not null references public.bookings(id) on delete cascade,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists admin_payment_failure_events_booking_idx
  on public.admin_payment_failure_events (booking_id, created_at desc);

alter table public.admin_payment_failure_events enable row level security;
revoke all on public.admin_payment_failure_events from public, anon, authenticated;
grant all on public.admin_payment_failure_events to service_role;

create table if not exists public.admin_payment_refund_events (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments(id) on delete cascade,
  booking_id uuid not null references public.bookings(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  amount_paise integer not null check (amount_paise > 0),
  refund_status text not null,
  provider_refund_id text,
  reference text not null,
  created_at timestamptz not null default now()
);

create index if not exists admin_payment_refund_events_booking_idx
  on public.admin_payment_refund_events (booking_id, created_at desc);

alter table public.admin_payment_refund_events enable row level security;
revoke all on public.admin_payment_refund_events from public, anon, authenticated;
grant all on public.admin_payment_refund_events to service_role;

create table if not exists public.admin_notification_scheduled_checks (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  event_type text not null check (event_type = 'booking.unassigned'),
  due_at timestamptz not null,
  scheduled_for_snapshot timestamptz,
  status text not null default 'pending' check (status in ('pending', 'sent', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists admin_notification_scheduled_checks_pending_idx
  on public.admin_notification_scheduled_checks (booking_id, event_type)
  where status = 'pending';
create index if not exists admin_notification_scheduled_checks_worker_idx
  on public.admin_notification_scheduled_checks (status, due_at);

alter table public.admin_notification_scheduled_checks enable row level security;
revoke all on public.admin_notification_scheduled_checks from public, anon, authenticated;
grant all on public.admin_notification_scheduled_checks to service_role;

create or replace function public.admin_notification_booking_payload(p_booking_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_service text;
  v_customer text;
  v_vendor text;
  v_driver text;
  v_vehicle text;
  v_area text;
  v_quantity text;
begin
  select * into v_booking from public.bookings where id = p_booking_id;
  if not found then return '{}'::jsonb; end if;

  select name into v_service from public.service_catalog where code = v_booking.service_code limit 1;
  select full_name into v_customer from public.profiles where id = v_booking.customer_id limit 1;
  select business_name into v_vendor from public.vendors where id = v_booking.vendor_id limit 1;
  select name into v_driver from public.drivers where id = v_booking.driver_id limit 1;
  select registration_number into v_vehicle from public.vehicles where id = v_booking.vehicle_id limit 1;

  v_area := coalesce(
    nullif(trim(split_part(v_booking.address_text, ',', greatest(array_length(string_to_array(v_booking.address_text, ','), 1) - 1, 1))), ''),
    'Not available'
  );
  v_quantity := coalesce(
    (select string_agg(coalesce(value->>'quantity', value->>'tankerCount', value->>'capacity', ''), ', ')
     from jsonb_array_elements(
       case when jsonb_typeof(v_booking.service_details) = 'array'
            then v_booking.service_details
            else '[]'::jsonb
       end
     )),
    'Not available'
  );

  return jsonb_build_object(
    'bookingId', v_booking.id,
    'reference', coalesce(v_booking.reference, v_booking.id::text),
    'createdAt', v_booking.created_at,
    'scheduledFor', v_booking.scheduled_for,
    'service', coalesce(v_service, v_booking.service_code),
    'capacity', coalesce(v_booking.capacity_litres::text, 'Not available'),
    'quantity', nullif(v_quantity, ''),
    'area', v_area,
    'amountPaise', v_booking.quoted_amount_paise,
    'paymentMethod', v_booking.payment_method,
    'status', v_booking.status,
    'customerName', coalesce(v_customer, 'Not available'),
    'customerPhoneMasked', case
      when coalesce(v_booking.customer_phone_e164, '') = '' then 'Not available'
      when length(v_booking.customer_phone_e164) > 6
        then left(v_booking.customer_phone_e164, 4) || '******' || right(v_booking.customer_phone_e164, 2)
      else '******'
    end,
    'vendorName', coalesce(v_vendor, 'Not available'),
    'driverName', coalesce(v_driver, 'Not available'),
    'vehicleRegistration', coalesce(v_vehicle, 'Not available')
  );
end;
$$;

revoke all on function public.admin_notification_booking_payload(uuid)
  from public, anon, authenticated;
grant execute on function public.admin_notification_booking_payload(uuid)
  to service_role;

create or replace function public.queue_admin_notification(
  p_booking_id uuid,
  p_event_type text,
  p_source_change_id uuid,
  p_payload jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.admin_notification_outbox (
    booking_id, event_type, channel, idempotency_key, source_change_id, recipient, payload
  )
  select
    p_booking_id,
    p_event_type,
    recipients.channel,
    p_event_type || ':' || p_source_change_id::text || ':' || recipients.channel || ':' || recipients.recipient,
    p_source_change_id,
    recipients.recipient,
    coalesce(p_payload, '{}'::jsonb)
  from public.admin_notification_recipients recipients
  on conflict (event_type, source_change_id, channel, recipient) do nothing;
end;
$$;

revoke all on function public.queue_admin_notification(uuid, text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.queue_admin_notification(uuid, text, uuid, jsonb)
  to service_role;

create or replace function public.queue_admin_notification_for_booking(
  p_booking_id uuid,
  p_event_type text,
  p_source_change_id uuid,
  p_extra_payload jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.queue_admin_notification(
    p_booking_id,
    p_event_type,
    p_source_change_id,
    public.admin_notification_booking_payload(p_booking_id)
      || jsonb_build_object('eventAt', now())
      || coalesce(p_extra_payload, '{}'::jsonb)
  );
end;
$$;

revoke all on function public.queue_admin_notification_for_booking(uuid, text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.queue_admin_notification_for_booking(uuid, text, uuid, jsonb)
  to service_role;

create or replace function public.schedule_admin_unassigned_check(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_minutes integer;
begin
  select * into v_booking from public.bookings where id = p_booking_id;
  if not found
     or v_booking.status <> 'pending_vendor'
     or v_booking.vendor_id is not null
     or v_booking.driver_id is not null then
    return;
  end if;
  select unassigned_alert_minutes into v_minutes from public.admin_notification_settings where id = 1;
  insert into public.admin_notification_scheduled_checks (booking_id, event_type, due_at, scheduled_for_snapshot)
  values (p_booking_id, 'booking.unassigned', now() + make_interval(mins => coalesce(v_minutes, 10)), v_booking.scheduled_for)
  on conflict (booking_id, event_type) where status = 'pending' do nothing;
end;
$$;

create or replace function public.cancel_admin_unassigned_check(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.admin_notification_scheduled_checks
  set status = 'cancelled', updated_at = now()
  where booking_id = p_booking_id and event_type = 'booking.unassigned' and status = 'pending';
end;
$$;

revoke all on function public.schedule_admin_unassigned_check(uuid)
  from public, anon, authenticated;
grant execute on function public.schedule_admin_unassigned_check(uuid)
  to service_role;
revoke all on function public.cancel_admin_unassigned_check(uuid)
  from public, anon, authenticated;
grant execute on function public.cancel_admin_unassigned_check(uuid)
  to service_role;

create or replace function public.enqueue_admin_notifications_from_booking_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.payment_method in ('cod', 'wallet') then
    perform public.queue_admin_notification_for_booking(new.id, 'booking.confirmed', new.id);
    perform public.schedule_admin_unassigned_check(new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_admin_notification_confirmed_trg on public.bookings;
create trigger bookings_admin_notification_confirmed_trg
after insert on public.bookings
for each row execute function public.enqueue_admin_notifications_from_booking_insert();

create or replace function public.enqueue_admin_notifications_from_payment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking jsonb;
  v_reason text;
  v_failure_id uuid;
begin
  if new.status = 'paid' and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    perform public.queue_admin_notification_for_booking(
      new.booking_id,
      'booking.confirmed',
      new.id,
      jsonb_build_object('paymentStatus', 'paid')
    );
    perform public.schedule_admin_unassigned_check(new.booking_id);
  end if;

  if new.status = 'failed' and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    insert into public.admin_payment_failure_events (payment_id, booking_id, reason)
    values (
      new.id,
      new.booking_id,
      coalesce(
        nullif(new.error_description, ''),
        nullif(new.error_reason, ''),
        nullif(new.error_code, ''),
        nullif(new.raw_webhook #>> '{payload,payment,entity,error_description}', ''),
        'Payment was declined'
      )
    )
    returning id into v_failure_id;
    v_reason := coalesce(
      nullif(new.error_description, ''),
      nullif(new.error_reason, ''),
      nullif(new.error_code, ''),
      nullif(new.raw_webhook #>> '{payload,payment,entity,error_description}', ''),
      'Payment was declined'
    );
    perform public.queue_admin_notification_for_booking(
      new.booking_id,
      'payment.failed',
      v_failure_id,
      jsonb_build_object('paymentFailureReason', v_reason, 'amountPaise', new.amount_paise)
    );
  end if;
  return new;
end;
$$;

drop trigger if exists payments_admin_notification_trg on public.payments;
create trigger payments_admin_notification_trg
after insert or update of status on public.payments
for each row execute function public.enqueue_admin_notifications_from_payment();

create or replace function public.enqueue_admin_notifications_from_booking_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event_type text;
  v_booking public.bookings;
  v_actor text;
  v_refund_status text;
begin
  v_event_type := case new.to_status
    when 'en_route' then 'booking.dispatched'
    when 'cancelled' then 'booking.cancelled'
    when 'delivered' then 'booking.delivered'
    else null
  end;
  if v_event_type is null then return new; end if;

  if new.to_status = 'cancelled' then
    update public.admin_notification_outbox
    set status = 'cancelled', last_error = 'Superseded by booking cancellation', failed_at = now(), updated_at = now()
    where booking_id = new.booking_id
      and status in ('pending', 'failed')
      and event_type in ('booking.partner_assigned', 'booking.reassigned', 'booking.dispatched', 'booking.unassigned', 'booking.rescheduled');
    perform public.cancel_admin_unassigned_check(new.booking_id);
  end if;

  select * into v_booking from public.bookings where id = new.booking_id;
  select full_name into v_actor from public.profiles where id = new.actor_id;
  select case
    when coalesce(refunded_paise, 0) >= amount_paise and amount_paise > 0 then 'Refunded'
    when coalesce(refunded_paise, 0) > 0 then 'Partially refunded'
    else 'Not applicable'
  end into v_refund_status
  from public.payments where booking_id = new.booking_id limit 1;

  perform public.queue_admin_notification_for_booking(
    new.booking_id,
    v_event_type,
    new.id,
    jsonb_build_object(
      'eventAt', new.created_at,
      'dispatchedAt', case when new.to_status = 'en_route' then new.created_at else null end,
      'expectedArrival', case when new.to_status = 'en_route' then v_booking.scheduled_for else null end,
      'deliveredAt', case when new.to_status = 'delivered' then new.created_at else null end,
      'cancelledBy', coalesce(v_actor, 'Not available'),
      'reason', coalesce(v_booking.cancellation_reason, 'Not available'),
      'refundStatus', coalesce(v_refund_status, 'Not applicable')
    )
  );
  return new;
end;
$$;

drop trigger if exists booking_events_admin_notification_trg on public.booking_events;
create trigger booking_events_admin_notification_trg
after insert on public.booking_events
for each row execute function public.enqueue_admin_notifications_from_booking_event();

create or replace function public.enqueue_admin_notifications_from_booking_assignment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_change_id uuid;
  v_event_type text;
  v_actor_id uuid;
  v_reason text;
  v_previous_vendor text;
  v_previous_driver text;
begin
  if old.vendor_id is not distinct from new.vendor_id
     and old.driver_id is not distinct from new.driver_id
     and old.vehicle_id is not distinct from new.vehicle_id then
    return new;
  end if;

  v_event_type := case
    when old.vendor_id is null and old.driver_id is null and old.vehicle_id is null then 'booking.partner_assigned'
    else 'booking.reassigned'
  end;
  v_actor_id := nullif(current_setting('app.admin_notification_actor_id', true), '')::uuid;
  v_reason := nullif(current_setting('app.admin_notification_assignment_reason', true), '');

  insert into public.booking_assignment_changes (
    booking_id, actor_id, previous_vendor_id, previous_driver_id, previous_vehicle_id,
    vendor_id, driver_id, vehicle_id, reason
  )
  values (
    new.id, v_actor_id, old.vendor_id, old.driver_id, old.vehicle_id,
    new.vendor_id, new.driver_id, new.vehicle_id, v_reason
  )
  returning id into v_change_id;

  select business_name into v_previous_vendor from public.vendors where id = old.vendor_id;
  select name into v_previous_driver from public.drivers where id = old.driver_id;
  if v_event_type = 'booking.partner_assigned' then
    perform public.queue_admin_notification_for_booking(new.id, v_event_type, v_change_id);
  else
    perform public.queue_admin_notification_for_booking(
      new.id,
      v_event_type,
      v_change_id,
      jsonb_build_object(
        'previousPartner', coalesce(v_previous_vendor, v_previous_driver, 'Not available'),
        'newDriver', (public.admin_notification_booking_payload(new.id)->>'driverName'),
        'newVehicle', (public.admin_notification_booking_payload(new.id)->>'vehicleRegistration'),
        'reason', coalesce(v_reason, 'Not available')
      )
    );
  end if;

  perform public.cancel_admin_unassigned_check(new.id);
  return new;
end;
$$;

drop trigger if exists bookings_admin_notification_assignment_trg on public.bookings;
create trigger bookings_admin_notification_assignment_trg
after update of vendor_id, driver_id, vehicle_id on public.bookings
for each row execute function public.enqueue_admin_notifications_from_booking_assignment();

create or replace function public.enqueue_admin_notifications_from_driver_issue()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event_type text;
  v_booking jsonb;
  v_driver text;
  v_location text;
begin
  v_event_type := case new.category
    when 'vehicle_breakdown' then 'trip.breakdown'
    when 'gate_access' then 'trip.access_issue'
    else null
  end;
  if v_event_type is null then return new; end if;

  v_booking := public.admin_notification_booking_payload(new.booking_id);
  select name into v_driver from public.drivers where id = new.driver_id;
  select latitude::text || ', ' || longitude::text into v_location
  from public.vendor_location_updates
  where booking_id = new.booking_id
  order by recorded_at desc
  limit 1;
  perform public.queue_admin_notification_for_booking(
    new.booking_id,
    v_event_type,
    new.id,
    jsonb_build_object(
      'driver', coalesce(v_driver, 'Not available'),
      'vehicle', coalesce(v_booking->>'vehicleRegistration', 'Not available'),
      'location', coalesce(v_location, 'Not available'),
      'site', coalesce(v_booking->>'area', 'Not available'),
      'issue', new.details,
      'reportedAt', new.created_at
    )
  );
  return new;
end;
$$;

drop trigger if exists driver_order_issues_admin_notification_trg on public.driver_order_issues;
create trigger driver_order_issues_admin_notification_trg
after insert on public.driver_order_issues
for each row execute function public.enqueue_admin_notifications_from_driver_issue();

create or replace function public.enqueue_admin_notifications_from_partner_rejection()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking_id uuid;
  v_booking jsonb;
  v_rejected_by text;
begin
  select business_name into v_rejected_by
  from public.vendors where owner_profile_id = new.recipient_id limit 1;
  v_booking_id := nullif(new.payload->>'bookingId', '')::uuid;
  if v_booking_id is null then return new; end if;
  v_booking := public.admin_notification_booking_payload(v_booking_id);
  perform public.queue_admin_notification_for_booking(
    v_booking_id,
    'partner.rejected',
    new.id,
    jsonb_build_object(
      'rejectedBy', coalesce(v_rejected_by, 'Not available'),
      'reason', coalesce(new.payload->>'declineReason', 'Not available')
    )
  );
  return new;
end;
$$;

drop trigger if exists notifications_admin_partner_rejected_trg on public.notifications;
create trigger notifications_admin_partner_rejected_trg
after update of event_type on public.notifications
for each row
when (old.event_type = 'vendor_order_created' and new.event_type = 'vendor_order_declined')
execute function public.enqueue_admin_notifications_from_partner_rejection();

create or replace function public.enqueue_admin_notifications_from_driver_rejection()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_driver text;
begin
  if new.status <> 'declined' or (tg_op = 'UPDATE' and old.status = 'declined') then return new; end if;
  select name into v_driver from public.drivers where id = new.driver_id;
  perform public.queue_admin_notification_for_booking(
    new.booking_id,
    'partner.rejected',
    new.id,
    jsonb_build_object(
      'rejectedBy', coalesce(v_driver, 'Not available'),
      'reason', coalesce(new.rejection_reason, 'Not available')
    )
  );
  return new;
end;
$$;

drop trigger if exists driver_order_offers_admin_rejection_trg on public.driver_order_offers;
create trigger driver_order_offers_admin_rejection_trg
after insert or update of status on public.driver_order_offers
for each row
when (new.status = 'declined')
execute function public.enqueue_admin_notifications_from_driver_rejection();

create or replace function public.enqueue_admin_notification_reschedule(
  p_booking_id uuid,
  p_actor_id uuid,
  p_scheduled_for timestamptz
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
  select * into v_booking
  from public.bookings
  where id = p_booking_id and customer_id = p_actor_id
    and status in ('pending_vendor', 'vendor_assigned', 'accepted')
  for update;
  if not found then return null; end if;
  if v_booking.scheduled_for is not distinct from p_scheduled_for then return v_booking; end if;
  v_old_schedule := v_booking.scheduled_for;

  update public.admin_notification_outbox
  set status = 'cancelled', last_error = 'Superseded by booking reschedule', failed_at = now(), updated_at = now()
  where booking_id = p_booking_id and status in ('pending', 'failed')
    and event_type in ('booking.unassigned', 'booking.rescheduled');

  update public.admin_notification_scheduled_checks
  set status = 'cancelled', updated_at = now()
  where booking_id = p_booking_id and status = 'pending';

  update public.bookings
  set scheduled_for = p_scheduled_for, updated_at = now()
  where id = p_booking_id
  returning * into v_booking;

  insert into public.booking_schedule_changes (booking_id, actor_id, previous_scheduled_for, scheduled_for)
  values (p_booking_id, p_actor_id, v_old_schedule, p_scheduled_for)
  returning id into v_change_id;

  select full_name into v_actor from public.profiles where id = p_actor_id;
  perform public.queue_admin_notification_for_booking(
    p_booking_id,
    'booking.rescheduled',
    v_change_id,
    jsonb_build_object(
      'oldSchedule', v_old_schedule,
      'newSchedule', p_scheduled_for,
      'changedBy', coalesce(v_actor, 'Not available')
    )
  );
  perform public.schedule_admin_unassigned_check(p_booking_id);
  return v_booking;
end;
$$;

revoke all on function public.enqueue_admin_notification_reschedule(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.enqueue_admin_notification_reschedule(uuid, uuid, timestamptz)
  to service_role;

create or replace function public.record_admin_refund_event(
  p_payment_id uuid,
  p_actor_id uuid,
  p_refunded_after integer,
  p_refund_amount integer,
  p_provider_refund_id text,
  p_reference text
) returns public.payments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment public.payments;
  v_event_id uuid;
  v_refund_status text;
begin
  update public.payments
  set status = case when p_refunded_after >= amount_paise then 'refunded' else 'paid' end,
      updated_at = now()
  where id = p_payment_id and refunded_paise = p_refunded_after
  returning * into v_payment;
  if not found then raise exception 'REFUND_STATUS_CHANGED'; end if;

  v_refund_status := case
    when p_refunded_after >= v_payment.amount_paise then 'Refunded'
    else 'Partially refunded'
  end;
  insert into public.admin_payment_refund_events (
    payment_id, booking_id, actor_id, amount_paise, refund_status, provider_refund_id, reference
  ) values (
    v_payment.id, v_payment.booking_id, p_actor_id, p_refund_amount, v_refund_status,
    p_provider_refund_id, coalesce(nullif(p_reference, ''), 'Not available')
  ) returning id into v_event_id;

  perform public.queue_admin_notification_for_booking(
    v_payment.booking_id,
    'refund.updated',
    v_event_id,
    jsonb_build_object(
      'refundAmountPaise', p_refund_amount,
      'refundStatus', v_refund_status,
      'refundReference', coalesce(nullif(p_provider_refund_id, ''), p_reference, 'Not available')
    )
  );
  return v_payment;
end;
$$;

revoke all on function public.record_admin_refund_event(uuid, uuid, integer, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.record_admin_refund_event(uuid, uuid, integer, integer, text, text)
  to service_role;

create or replace function public.run_admin_unassigned_notification_sweep(p_batch_size integer default 50)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_check public.admin_notification_scheduled_checks;
  v_count integer := 0;
  v_booking public.bookings;
begin
  for v_check in
    select * from public.admin_notification_scheduled_checks
    where status = 'pending' and due_at <= now()
    order by due_at
    for update skip locked
    limit greatest(1, least(p_batch_size, 500))
  loop
    select * into v_booking from public.bookings where id = v_check.booking_id for update;
    if not found
       or v_booking.status <> 'pending_vendor'
       or v_booking.vendor_id is not null
       or v_booking.driver_id is not null then
      update public.admin_notification_scheduled_checks
      set status = 'cancelled', updated_at = now()
      where id = v_check.id;
      continue;
    end if;

    perform public.queue_admin_notification_for_booking(
      v_booking.id,
      'booking.unassigned',
      v_check.id,
      jsonb_build_object('schedule', v_booking.scheduled_for)
    );
    update public.admin_notification_scheduled_checks
    set status = 'sent', updated_at = now()
    where id = v_check.id;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.run_admin_unassigned_notification_sweep(integer)
  from public, anon, authenticated;
grant execute on function public.run_admin_unassigned_notification_sweep(integer)
  to service_role;

create or replace function public.transition_booking_with_notification_context(
  p_booking_id uuid,
  p_actor_id uuid,
  p_next_status public.booking_status,
  p_vendor_id uuid default null,
  p_vehicle_id uuid default null,
  p_driver_id uuid default null,
  p_cancellation_reason text default null,
  p_assignment_reason text default null
) returns public.bookings
language plpgsql
security definer
set search_path = public
as $$
begin
  perform set_config('app.admin_notification_actor_id', coalesce(p_actor_id::text, ''), true);
  perform set_config('app.admin_notification_assignment_reason', coalesce(p_assignment_reason, ''), true);
  return public.transition_booking(
    p_booking_id, p_actor_id, p_next_status, p_vendor_id, p_vehicle_id, p_driver_id, p_cancellation_reason
  );
end;
$$;

revoke all on function public.transition_booking_with_notification_context(uuid, uuid, public.booking_status, uuid, uuid, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.transition_booking_with_notification_context(uuid, uuid, public.booking_status, uuid, uuid, uuid, text, text)
  to service_role;

create or replace function public.transition_booking_if_status_with_notification_context(
  p_booking_id uuid,
  p_actor_id uuid,
  p_expected_status public.booking_status,
  p_next_status public.booking_status,
  p_vendor_id uuid default null,
  p_vehicle_id uuid default null,
  p_driver_id uuid default null,
  p_cancellation_reason text default null,
  p_assignment_reason text default null
) returns public.bookings
language plpgsql
security definer
set search_path = public
as $$
begin
  perform set_config('app.admin_notification_actor_id', coalesce(p_actor_id::text, ''), true);
  perform set_config('app.admin_notification_assignment_reason', coalesce(p_assignment_reason, ''), true);
  return public.transition_booking_if_status(
    p_booking_id, p_actor_id, p_expected_status, p_next_status,
    p_vendor_id, p_vehicle_id, p_driver_id, p_cancellation_reason
  );
end;
$$;

revoke all on function public.transition_booking_if_status_with_notification_context(uuid, uuid, public.booking_status, public.booking_status, uuid, uuid, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.transition_booking_if_status_with_notification_context(uuid, uuid, public.booking_status, public.booking_status, uuid, uuid, uuid, text, text)
  to service_role;
