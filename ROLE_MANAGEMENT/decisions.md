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
2. View-as must use a dedicated, clearly labelled demo/sandbox profile. No
   suitable sandbox role profiles or isolation boundary were found in the
   repository, so the feature must remain disabled until that environment is
   provisioned. Do not impersonate a real customer/vendor account.
3. Admin approvals remain mandatory for profiles created by role promotion.
   No role transition may auto-approve a new vendor, dispatcher, or admin.
4. Access and refresh sessions must be invalidated for all clients on a role
   change. A short-lived switch token cannot use refresh endpoints or elevate
   from its signed claims alone; it must be backed by server-side revocable
   switch state.
5. A role-change audit should use a dedicated append-only role-management
   audit record with actor, target, roles, switch ID, reason, client, time, IP,
   device, outcome, and failed/denied result. Existing generic `audit_logs`
   does not itself enforce the requested role-change history semantics.
6. If the feature flag is disabled, expose no UI and return `FEATURE_DISABLED`
   with 404 from any implemented feature route. Unknown paths remain ordinary
   404s; clients must fail closed if config cannot be loaded.

## Role transition table

| From | To | Required profile action | Approval | Preserved data |
| --- | --- | --- | --- | --- |
| Any non-vendor | vendor | Create vendor record; do not overwrite existing customer identity | `pending` | Customer identity/contact, history, orders, invoices, payments |
| Any non-dispatcher | dispatcher | Create driver/dispatcher record and assignments only through the existing approval workflow | `pending` | Customer identity/contact, history, orders, invoices, payments |
| Any non-admin | admin | Create admin profile/record | `pending`; another approved admin must approve | Customer identity/contact, history, orders, invoices, payments |
| vendor | customer | Deactivate vendor profile, vehicles, and driver assignments; never delete | Not applicable | All history, orders, invoices, payments, customer data |
| dispatcher | customer | Deactivate dispatcher/driver profile and assignments; never delete | Not applicable | All history, orders, invoices, payments, customer data |
| admin | customer | Deactivate admin access/profile; block demotion of the last active approved admin | Not applicable | All history, invoices, payments, customer data |
| Other role pair | Any allowed role | Apply target profile rule above; preserve historical records | Target approval as above | Customer data and all historical records |

Every transition must block on active/open work or unsettled payments, except
where an explicit, audited reassignment workflow has completed first.

## Policy tables

Restricted while switched: payment creation/confirmation, payment verification
and webhooks, email/phone/password/MPIN changes, customer delivery OTP
verification, account deletion, and approval/rejection of vendors, drivers, or
admins. Backend authorization—not navigation hiding—must enforce this list.

Token lifetimes: switch access token maximum 30 minutes, never refreshed;
normal admin token lifecycle remains the existing auth provider's lifecycle.
Undo window: 24 hours, with safeguards and a new audit entry on undo.

## Not yet implemented

The flag plumbing is implemented, but not the role-switch token issuer/revoker,
recent-reauth assertion, transaction RPC, user/role endpoints, role audit
storage, socket revocation, or either client workflow. Enabling either flag
would expose a UI/config value without a complete feature and is not supported.
Keep both off. Before enabling, first design and test a server-verifiable
reauth proof and a database transaction/locking path against the deployed
Supabase schema.
