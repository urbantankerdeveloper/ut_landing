# Admin role features: decisions and verified constraints

## Current audit

- There are two Git repositories in this workspace. The shared Node/Express
  backend is `ut_landing/backend`; Flutter is `urban_tanker_app`.
- Backend `GET /api/config/flags` already serves public feature flags. Its
  existing environment JSON parser rejects unknown keys, so both new flags
  must be registered there as well as exposed to clients.
- `requireRole` currently checks only `request.profile.role`. Profile
  resolution selects `id,role,full_name`, not admin approval/activity fields.
- Socket auth validates the token, but the current connection flow joins
  `customer:<userId>` before role resolution and later joins `admins` from the
  stored profile role. This is not sufficient for safe view-as authorization.
- Existing admin approval records use `admin_approval_status`; existing login
  flows and client MPIN unlock flows do not establish a server-verifiable,
  recent-re-auth assertion for a sensitive API action.
- Backend persistence is Supabase/Postgres via Supabase client calls. The
  repository has no existing portable transaction/row-lock role-change API;
  multi-write mutations through the current client cannot satisfy the required
  single transaction/optimistic version check by composing ordinary requests.
- Web persists only the user profile in `sessionStorage` and holds access
  tokens in its Zustand session store. Flutter persists access and refresh
  tokens in secure storage. These are distinct client sessions.

## Safest choices

1. Both flags default to `false`. The backend flag is authoritative, and
   neither web nor Flutter build-time configuration can override it.
2. View-as is a clearly labelled, read-only view under the admin's real
   identity until isolated sandbox records are available. It must not impersonate
   a real customer/vendor account, return another user's data, or mutate any
   record. This deliberately stricter policy may be relaxed only after a
   separately reviewed sandbox design.
3. Admin approvals remain mandatory for profiles created by role promotion.
   No role transition may auto-approve a new vendor, dispatcher, or admin.
4. Access and refresh sessions must be invalidated for all clients on a role
   change. A short-lived switch token cannot use refresh endpoints or elevate
   from its signed claims alone; it must be backed by server-side revocable
   switch state.
5. One dedicated append-only role-management audit table records switch and
   role-change actions with actor, target, roles, switch ID, reason, client,
   time, IP, device, outcome, and failed/denied result. Existing generic
   `audit_logs` does not enforce these semantics.
6. If the feature flag is disabled, expose no UI and return `FEATURE_DISABLED`
   with 404 from any implemented feature route. Unknown paths remain ordinary
   404s; clients must fail closed if config cannot be loaded.

## Role transition table

| From | To | Required profile action | Approval | Preserved data |
| --- | --- | --- | --- | --- |
| Any non-vendor | vendor | Create or reset a pending vendor record; do not overwrite customer identity | `pending` | Customer identity/contact, history, orders, invoices, payments |
| Any non-dispatcher | dispatcher | Set profile role pending; approval uses Admin Accounts. Do not implicitly create driver records or assignments. | `pending` | Customer identity/contact, history, orders, invoices, payments |
| Any non-admin | admin | Set profile role to admin pending | `pending`; another approved admin must approve | Customer identity/contact, history, orders, invoices, payments |
| vendor | customer | Deactivate linked vendor, vehicle, and driver records; never delete | Not applicable | All history, orders, invoices, payments, customer data |
| dispatcher | customer | Set profile role to customer; deactivate any linked legacy vendor, vehicle, or driver records; never delete | Not applicable | All history, orders, invoices, payments, customer data |
| admin | customer | Deactivate admin access by changing the profile role; block demotion of the last active approved admin | Not applicable | All history, invoices, payments, customer data |
| Other role pair | Any allowed role | Apply target profile rule above; preserve historical records | Target approval as above | Customer data and all historical records |

Every transition must block on active/open work or unsettled payments, except
where an explicit, audited reassignment workflow has completed first.

## Policy tables

Restricted while switched: payment creation/confirmation, payment verification
and webhooks, email/phone/password/MPIN changes, customer delivery OTP
verification, account deletion, and approval/rejection of vendors, drivers, or
admins. Backend authorization—not navigation hiding—must enforce this list.

Token lifetimes: switch access token maximum 30 minutes, never refreshed;
restored admin access tokens are database-checked, short-lived, and not
refreshable. Re-auth proofs are purpose/client/admin-bound, single-use, and
expire after five minutes. Password and server-stored MPIN verification are
supported; OTP proof issuance is withheld until a verified current-admin OTP
flow can be bound to the exact purpose. Local biometric unlock alone is not
server-verifiable. Undo window: 24 hours, with safeguards and a new audit
entry on undo.

## Database-backed transition safeguards

- Role changes and undo run through one Postgres RPC transaction using
  `SELECT ... FOR UPDATE`, an expected role version, and a final active-admin
  count check while the profile row is locked.
- Active legacy bookings, normalized orders/fulfilments, unsettled payments,
  and payment checkouts awaiting confirmation block every role transition
  until an authorized reassignment/settlement flow completes.
- New vendor, dispatcher, and admin roles remain pending. A target profile
  must pass the established approval checks before it receives any role access.
- Dispatcher promotion remains pending through the Admin Accounts approval
  path; it does not create an active dispatcher or vendor/driver data
  implicitly.
- Existing vendor, driver, and vehicle records are deactivated in place; they
  are never deleted. Historical booking/fulfilment assignments remain intact.
  Active work must be reassigned before a role change. Customer identity and
  all historical orders/payments remain preserved.
- A role transition preserves the account's existing active/suspended state;
  changing a role cannot reactivate a suspended account.
- Password and MPIN changes invalidate switch sessions. Role changes increment
  a database-backed session version and revoke Supabase refresh sessions;
  middleware still checks the current profile on every request.
- `ROLE_FEATURE_TOKEN_SECRET` is a dedicated 32+ character server secret and
  must be provisioned before either feature flag can be enabled.
- The atomic role transition and refresh-session deletion use a Postgres
  `SECURITY DEFINER` RPC with row/advisory locks. This code is isolated behind
  Supabase RPC calls; a future MySQL port needs an equivalent transaction and
  session-revocation implementation.

## Implementation status

The backend implementation is present in the working tree, and targeted
backend lint/tests currently pass. The migration has not been applied to any
database, and no PostgreSQL integration test has run. The web and Flutter
client workflows have not started. Keep both flags off until backend migration
validation, both client implementations, and the full test/review phases are
complete.

The mutation RPC uses PostgreSQL-specific PL/pgSQL, advisory locks, JSONB
snapshots, and Supabase's `auth.sessions` table to satisfy the atomicity and
revocation requirements in the current Supabase deployment. A future MySQL
migration must reimplement these operations behind the same service contract;
this SQL is not portable as-is. Do not apply it to production without a
reviewed backup, staging verification, and explicit operational approval.
