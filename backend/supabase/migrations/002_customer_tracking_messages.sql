alter table public.profiles
  add column if not exists whatsapp_tracking_opt_in boolean not null default false,
  add column if not exists whatsapp_tracking_opt_in_at timestamptz;

create table if not exists public.customer_tracking_message_outbox (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  event_key text not null,
  event_type text not null check (event_type in ('assigned','reassigned','trip_started','cancelled','delivered')),
  channel text not null check (channel in ('email','whatsapp')),
  status text not null default 'pending' check (status in ('pending','sending','sent','failed','permanent_failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  provider_message_id text,
  provider_response jsonb,
  last_error text,
  sent_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_key, channel)
);
create index if not exists customer_tracking_message_outbox_worker_idx
  on public.customer_tracking_message_outbox (status, next_attempt_at, created_at);
create index if not exists customer_tracking_message_outbox_booking_idx
  on public.customer_tracking_message_outbox (booking_id, created_at desc);
alter table public.customer_tracking_message_outbox enable row level security;
revoke all on public.customer_tracking_message_outbox from public, anon, authenticated;
grant all on public.customer_tracking_message_outbox to service_role;

create or replace function public.enqueue_customer_tracking_message(
  p_booking_id uuid,
  p_event_key text,
  p_event_type text
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.customer_tracking_message_outbox (booking_id, event_key, event_type, channel)
  values
    (p_booking_id, p_event_key, p_event_type, 'email'),
    (p_booking_id, p_event_key, p_event_type, 'whatsapp')
  on conflict (event_key, channel) do nothing;
end;
$$;
revoke all on function public.enqueue_customer_tracking_message(uuid, text, text) from public, anon, authenticated;
grant execute on function public.enqueue_customer_tracking_message(uuid, text, text) to service_role;

create or replace function public.enqueue_tracking_message_on_assignment()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.driver_id is not null
    and new.status in ('vendor_assigned','accepted','en_route','arrived')
    and (
      old.driver_id is distinct from new.driver_id
      or old.vehicle_id is distinct from new.vehicle_id
      or old.status not in ('vendor_assigned','accepted','en_route','arrived')
    )
  then
    perform public.enqueue_customer_tracking_message(
      new.id,
      'assignment:' || gen_random_uuid()::text,
      case
        when old.driver_id is null or old.status not in ('vendor_assigned','accepted','en_route','arrived') then 'assigned'
        else 'reassigned'
      end
    );
  end if;
  return new;
end;
$$;
drop trigger if exists bookings_tracking_message_assignment_trg on public.bookings;
create trigger bookings_tracking_message_assignment_trg
  after update of driver_id, vehicle_id, status on public.bookings
  for each row execute function public.enqueue_tracking_message_on_assignment();

create or replace function public.enqueue_tracking_message_on_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  tracking_event text;
begin
  tracking_event := case new.to_status
    when 'en_route' then 'trip_started'
    when 'cancelled' then 'cancelled'
    when 'delivered' then 'delivered'
    else null
  end;
  if tracking_event is not null and new.from_status is distinct from new.to_status then
    perform public.enqueue_customer_tracking_message(
      new.booking_id,
      'booking-event:' || new.id::text,
      tracking_event
    );
  end if;
  return new;
end;
$$;
drop trigger if exists booking_events_tracking_message_status_trg on public.booking_events;
create trigger booking_events_tracking_message_status_trg
  after insert on public.booking_events
  for each row execute function public.enqueue_tracking_message_on_status();

insert into public.sms_templates (template_key, body, variables)
values
  (
    'booking_tracking_active',
    'Urban Tanker update for booking {{reference}}. Status: {{status}}. Driver: {{driver}} ({{phone}}). Vehicle: {{vehicle}}. ETA: {{eta}}. Track after signing in: {{trackingUrl}}',
    '{reference,status,driver,phone,vehicle,eta,trackingUrl}'
  ),
  (
    'booking_tracking_terminal',
    'Urban Tanker update for booking {{reference}}: {{status}}. This booking is no longer trackable. Contact Urban Tanker support if you need help.',
    '{reference,status}'
  )
on conflict (template_key) do nothing;

insert into public.email_templates (template_key, subject, body, variables)
values
  (
    'booking_tracking_active',
    'Booking {{reference}}: {{status}}',
    E'Hello,\n\nYour Urban Tanker booking {{reference}} is now {{status}}.\n\nDriver: {{driver}}\nPhone: {{phone}}\nVehicle: {{vehicle}}\nETA: {{eta}}\n\nSign in to view live tracking: {{trackingUrl}}',
    '{reference,status,driver,phone,vehicle,eta,trackingUrl}'
  ),
  (
    'booking_tracking_terminal',
    'Booking {{reference}}: {{status}}',
    E'Hello,\n\nYour Urban Tanker booking {{reference}} is now {{status}} and is no longer trackable.\n\nContact Urban Tanker support if you need help.',
    '{reference,status}'
  )
on conflict (template_key) do nothing;
