create table if not exists public.admin_notification_outbox (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  event_type text not null
    check (event_type in ('booking.confirmed', 'booking.partner_assigned', 'booking.dispatched')),
  channel text not null check (channel in ('email', 'whatsapp')),
  idempotency_key text not null,
  recipient text not null default '',
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed', 'permanent_failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  provider_message_id text,
  provider_status text,
  provider_response jsonb,
  last_error text,
  recipient_results jsonb not null default '{}'::jsonb,
  sent_at timestamptz,
  delivered_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (booking_id, event_type, channel),
  unique (idempotency_key)
);

create index if not exists admin_notification_outbox_worker_idx
  on public.admin_notification_outbox (status, next_attempt_at, created_at);

create index if not exists admin_notification_outbox_booking_idx
  on public.admin_notification_outbox (booking_id, created_at desc);

alter table public.admin_notification_outbox enable row level security;
revoke all on public.admin_notification_outbox from public, anon, authenticated;
grant all on public.admin_notification_outbox to service_role;

-- Queue one email row and one WhatsApp row
create or replace function public.queue_admin_notification(
  p_booking_id uuid,
  p_event_type text,
  p_payload jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.admin_notification_outbox (
    booking_id, event_type, channel, idempotency_key, recipient, payload
  ) values
    (p_booking_id, p_event_type, 'email',
     p_booking_id::text || ':' || p_event_type || ':email',
     'configured-admin-emails', p_payload),
    (p_booking_id, p_event_type, 'whatsapp',
     p_booking_id::text || ':' || p_event_type || ':whatsapp',
     'configured-admin-whatsapp-numbers', p_payload)
  on conflict (booking_id, event_type, channel) do nothing;
end;
$$;

revoke all on function public.queue_admin_notification(uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.queue_admin_notification(uuid, text, jsonb)
  to service_role;

-- Build the message payload for a booking
create or replace function public.admin_notification_booking_payload(
  p_booking_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.bookings;
  v_service text;
  v_profile text;
  v_vendor text;
  v_driver text;
  v_vehicle text;
  v_area text;
  v_quantity text;
begin
  select * into v_booking
  from public.bookings
  where id = p_booking_id;
  if not found then return '{}'::jsonb; end if;

  select name into v_service
  from public.service_catalog
  where code = v_booking.service_code
  limit 1;

  select full_name into v_profile
  from public.profiles
  where id = v_booking.customer_id
  limit 1;

  select business_name into v_vendor
  from public.vendors
  where id = v_booking.vendor_id
  limit 1;

  select name into v_driver
  from public.drivers
  where id = v_booking.driver_id
  limit 1;

  select registration_number into v_vehicle
  from public.vehicles
  where id = v_booking.vehicle_id
  limit 1;

  v_area := coalesce(
    nullif(trim(split_part(v_booking.address_text, ',', -2)), ''),
    'Not provided'
  );

  v_quantity := coalesce(
    (select string_agg(coalesce(value->>'quantity', value->>'tankerCount', value->>'capacity', ''), ', ')
     from jsonb_array_elements(
       case when jsonb_typeof(v_booking.service_details) = 'array'
            then v_booking.service_details
            else '[]'::jsonb
       end
     )),
    ''
  );

  return jsonb_build_object(
    'bookingId', v_booking.id,
    'reference', v_booking.reference,
    'createdAt', v_booking.created_at,
    'scheduledFor', v_booking.scheduled_for,
    'service', coalesce(v_service, v_booking.service_code),
    'capacity', coalesce(v_booking.capacity_litres::text, ''),
    'quantity', v_quantity,
    'area', v_area,
    'address', v_booking.address_text,
    'amountPaise', v_booking.quoted_amount_paise,
    'paymentMethod', v_booking.payment_method,
    'status', v_booking.status,
    'customerName', coalesce(v_profile, 'Customer'),
    'customerPhoneMasked', case
      when coalesce(v_booking.customer_phone_e164, '') = '' then ''
      when length(v_booking.customer_phone_e164) > 6
        then left(v_booking.customer_phone_e164, 4) || '******' ||
             right(v_booking.customer_phone_e164, 2)
      else '******'
    end,
    'vendorName', v_vendor,
    'driverName', v_driver,
    'vehicleRegistration', v_vehicle
  );
end;
$$;

revoke all on function public.admin_notification_booking_payload(uuid)
  from public, anon, authenticated;
grant execute on function public.admin_notification_booking_payload(uuid)
  to service_role;

create or replace function public.queue_admin_notification_for_booking(
  p_booking_id uuid,
  p_event_type text
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.queue_admin_notification(
    p_booking_id,
    p_event_type,
    public.admin_notification_booking_payload(p_booking_id)
  );
end;
$$;

revoke all on function public.queue_admin_notification_for_booking(uuid, text)
  from public, anon, authenticated;
grant execute on function public.queue_admin_notification_for_booking(uuid, text)
  to service_role;

-- Triggers: a notification error is logged and does not block the booking
create or replace function public.enqueue_admin_notifications_from_booking_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    perform public.queue_admin_notification_for_booking(new.id, 'booking.confirmed');
  exception when others then
    raise warning 'admin notification failed for booking %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists bookings_admin_notification_confirmed_trg on public.bookings;
create trigger bookings_admin_notification_confirmed_trg
after insert on public.bookings
for each row execute function public.enqueue_admin_notifications_from_booking_insert();

create or replace function public.enqueue_admin_notifications_from_booking_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    if new.to_status = 'vendor_assigned' then
      perform public.queue_admin_notification_for_booking(new.booking_id, 'booking.partner_assigned');
    elsif new.to_status = 'en_route' then
      perform public.queue_admin_notification_for_booking(new.booking_id, 'booking.dispatched');
    end if;
  exception when others then
    raise warning 'admin notification failed for booking %: %', new.booking_id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists booking_events_admin_notification_trg on public.booking_events;
create trigger booking_events_admin_notification_trg
after insert on public.booking_events
for each row execute function public.enqueue_admin_notifications_from_booking_event();

insert into public.sms_templates (template_key, body, variables, is_active)
values
  ('admin_booking_confirmed',
   'Urban Tanker: {{detail}} Open admin: {{trackingUrl}}',
   '{reference,status,detail,trackingUrl}', true),
  ('admin_partner_assigned',
   'Urban Tanker: {{detail}} Open admin: {{trackingUrl}}',
   '{reference,status,detail,trackingUrl}', true),
  ('admin_dispatched',
   'Urban Tanker: {{detail}} Open admin: {{trackingUrl}}',
   '{reference,status,detail,trackingUrl}', true)
on conflict (template_key) do nothing;
