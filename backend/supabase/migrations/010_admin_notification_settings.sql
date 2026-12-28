create or replace function public.admin_update_notification_settings(
  p_actor_id uuid,
  p_unassigned_alert_minutes integer,
  p_email_recipients text[],
  p_whatsapp_recipients text[]
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old_minutes integer;
  v_old_emails text[];
  v_old_whatsapp text[];
begin
  if not exists (
    select 1 from public.profiles
    where id = p_actor_id
      and role = 'admin'
      and admin_role = 'super_admin'
      and coalesce(is_active, true)
  ) then
    raise exception 'SUPER_ADMIN_ACCESS_REQUIRED';
  end if;
  if p_unassigned_alert_minutes not between 1 and 10080
     or coalesce(cardinality(p_email_recipients), 0) not between 1 and 50
     or coalesce(cardinality(p_whatsapp_recipients), 0) not between 1 and 50
     or (select count(distinct recipient) from unnest(p_email_recipients) as items(recipient))
        <> cardinality(p_email_recipients)
     or (select count(distinct recipient) from unnest(p_whatsapp_recipients) as items(recipient))
        <> cardinality(p_whatsapp_recipients)
     or exists (
       select 1 from unnest(p_email_recipients) as items(recipient)
       where recipient !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     )
     or exists (
       select 1 from unnest(p_whatsapp_recipients) as items(recipient)
       where recipient !~ '^\+[1-9][0-9]{7,14}$'
     ) then
    raise exception 'ADMIN_NOTIFICATION_SETTINGS_INVALID';
  end if;

  select unassigned_alert_minutes into v_old_minutes
  from public.admin_notification_settings where id = 1 for update;
  select coalesce(array_agg(recipient order by recipient), '{}'::text[])
  into v_old_emails
  from public.admin_notification_recipients where channel = 'email';
  select coalesce(array_agg(recipient order by recipient), '{}'::text[])
  into v_old_whatsapp
  from public.admin_notification_recipients where channel = 'whatsapp';

  insert into public.admin_notification_settings (id, unassigned_alert_minutes, updated_at)
  values (1, p_unassigned_alert_minutes, now())
  on conflict (id) do update
    set unassigned_alert_minutes = excluded.unassigned_alert_minutes,
        updated_at = excluded.updated_at;
  delete from public.admin_notification_recipients;
  insert into public.admin_notification_recipients (channel, recipient)
  select 'email', recipient from unnest(p_email_recipients) as items(recipient);
  insert into public.admin_notification_recipients (channel, recipient)
  select 'whatsapp', recipient from unnest(p_whatsapp_recipients) as items(recipient);

  insert into public.audit_logs(actor_id, action, entity_type, metadata)
  values (
    p_actor_id,
    'admin.notification_settings_updated',
    'admin_notification_settings',
    jsonb_build_object(
      'old', jsonb_build_object(
        'unassignedAlertMinutes', v_old_minutes,
        'emailRecipients', v_old_emails,
        'whatsappRecipients', v_old_whatsapp
      ),
      'new', jsonb_build_object(
        'unassignedAlertMinutes', p_unassigned_alert_minutes,
        'emailRecipients', p_email_recipients,
        'whatsappRecipients', p_whatsapp_recipients
      )
    )
  );
  return jsonb_build_object(
    'unassignedAlertMinutes', p_unassigned_alert_minutes,
    'emailRecipients', p_email_recipients,
    'whatsappRecipients', p_whatsapp_recipients
  );
end;
$$;

revoke all on function public.admin_update_notification_settings(uuid, integer, text[], text[])
  from public, anon, authenticated;
grant execute on function public.admin_update_notification_settings(uuid, integer, text[], text[])
  to service_role;
