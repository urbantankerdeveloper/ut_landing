# Database SQL policy

The schema SQL is consolidated into `supabase/001_initial.sql`. The former
incremental SQL files are intentionally not retained, so there is no supported
incremental upgrade path for an existing database. Existing deployments must
not run `npm run db:reset` to attempt an upgrade.

`001_initial.sql` is destructive: it drops the public schema and deletes
Supabase auth users. Use `npm run db:reset` only for a disposable database after
confirming its target and backups; the guarded reset also empties every Supabase
Storage bucket through the Storage API. Do not execute this SQL directly or run
the reset against data that must be kept.

`npm run db:migrate` intentionally fails when no incremental SQL files are
present. Do not restore the deleted migration history as a shortcut to upgrade
an existing database; any future upgrade path must be designed and reviewed
separately.
