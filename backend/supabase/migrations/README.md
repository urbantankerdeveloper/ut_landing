# Incremental database migrations

Add reviewed, additive SQL changes here as files named
`NNN_short_description.sql`, using a unique, increasing numeric prefix. Each
file is applied once, in filename order, inside its own transaction. Applied
files are checksummed; do not edit or remove one after it has been applied.
Create a new migration to correct a prior change.
Do not include explicit `BEGIN`, `COMMIT`, or `ROLLBACK` statements in a
migration; the runner manages the transaction.

Build the backend first, then run `npm run db:migrate` from `backend/` after
taking and verifying a database backup. The command uses `SUPABASE_DB_URL`, records applied files in
`public.schema_migrations`, and serializes concurrent runs with a PostgreSQL
advisory lock. It does not run automatically during server startup.

`backend/supabase/001_initial.sql` is a destructive canonical reset: it drops
the public schema and deletes all Supabase auth users. Use `npm run db:reset`
from `backend/` rather than executing the SQL directly; the guarded reset also
empties every Supabase Storage bucket through the Storage API. Do not run it
against a database or storage project containing data that must be kept. The
migration runner does not apply or reconcile this reset script automatically.
The canonical reset includes migrations 007-012 and records their current
checksums after installation so a subsequent `npm run db:migrate` does not
reapply those bundled changes. Keep the incremental migration files for
databases that were not installed from the canonical reset.

`002_transition_booking_expected_status.sql` adds atomic original-status
preconditions for offline booking and multi-service fulfilment transitions.
Review it against the deployed booking and fulfilment RPC definitions and apply
it with the migration runner before enabling client replay. It is not applied
automatically at startup.

`003_admin_cancelled_booking_reassignment.sql` allows admins and dispatchers to
reassign cancelled bookings through the assignment workflow. It clears the old
cancellation reason and delivery OTP, and removes previous fleet assignments
when the booking is moved to another vendor. Apply it with the migration runner
after taking and verifying a database backup.

`004_delivery_partner_api.sql` links approved driver records to authenticated
profiles and adds an atomic driver-offer acceptance workflow. Apply it with the
migration runner after taking and verifying a database backup.

`005_driver_order_issues.sql` adds the access-issue reports submitted by
assigned delivery partners. Apply it with the migration runner after taking
and verifying a database backup.

`006_admin_notification_outbox.sql` adds transactional admin email and
WhatsApp outbox rows for booking confirmation, partner assignment, and dispatch
events. Apply it with the migration runner after taking and verifying a database
backup.

`007_admin_notification_events.sql` upgrades that outbox to recipient-specific
idempotency and adds booking cancellation, reassignment, rescheduling, rejection,
unassigned, trip issue, delivery, payment failure, and refund events. It also
adds the scheduled unassigned check and transition context RPCs. Apply it with
the migration runner after taking and verifying a database backup. The backend
must be deployed with `backend/templates/admin_email_template.html`; the
Hostinger package script includes it.

`008_admin_roles_and_email_mfa.sql` assigns existing admin accounts the
Super-admin role, adds the Super admin/Operations/Finance role constraint,
allows email MFA challenges, and installs service-role-only atomic access and
MFA-attempt RPCs, plus a service-role-only table to bind MFA verification to
the issued auth session. The access RPC prevents deactivating or demoting the
last active Super admin.
Apply it with the migration runner before deploying the role-aware admin API.

`009_admin_booking_controls.sql` enforces assignment eligibility and concurrent
vehicle/driver availability, requires a reason for admin reassignment, records
assignment and status changes in the audit log, and adds an atomic audited admin
reschedule RPC with notification outbox delivery. Apply it with the migration
runner before deploying the admin booking detail and reschedule endpoints.

`010_admin_notification_settings.sql` adds the Super-admin-only atomic update
for alert recipients and the unassigned-booking timeout, including old/new
values in the audit log. Apply it before enabling the notification settings UI.

`011_coupon_max_discount.sql` adds the optional maximum discount amount used to
cap percentage or flat coupon discounts during server-side booking quotes.
Apply it before deploying coupon limit controls.

`012_public_signup_roles.sql` records multiple roles per account and allows a
publicly registered Admin account to exist without an assigned admin permission
role. Unassigned Admin accounts can authenticate but remain blocked from
privileged admin APIs until an existing admin assigns access. Apply it before
deploying the shared sign-up and role-selection endpoints.

`013_driver_nearby_notification.sql` adds the per-booking atomic notification
claim used to notify customers when their delivery partner is within 500 meters.
Apply it before deploying the driver location notification change.
