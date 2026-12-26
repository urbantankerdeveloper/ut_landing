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
