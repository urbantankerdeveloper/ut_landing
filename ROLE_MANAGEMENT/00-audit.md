# Admin role features: Phase 0 audit

## Scope inspected

There are two repositories for this three-part deployment: `ut_landing`
contains both the React/Vite web client and the shared Node/Express backend;
`urban_tanker_app` contains the Flutter client. The branches
`feature/admin-role-management` already exist in both repositories, are based
on local `main`, and both worktrees were clean at audit time. No application
code was changed during this audit.

The existing branch includes flag-contract scaffolding:

- Backend `adminRoleSwitcher` and `adminRoleManagement` flags are registered
  with `false` defaults in `backend/src/services/featureFlags.ts`.
- `GET /api/config/flags` in `backend/src/routes/config.ts` is already shared
  by both clients. Web validates the flags in `src/api/config.ts`; Flutter
  reads them through `lib/services/api/admin_api.dart`.
- `ROLE_MANAGEMENT/api-contract.md`, `decisions.md`, `testing.md`, and a
  README flag section already exist. These describe the intended contract and
  currently state that feature endpoints and flows are not implemented.

## Existing architecture and risks

### Backend identity and authorization

- `backend/src/middleware/auth.ts` verifies Supabase access tokens and resolves
  `profiles` into `request.profile`; `requireRole` authorizes only the stored
  `profile.role`. Current profile selection/cache contains only `id`, `role`,
  and `full_name`, not `is_active` or approval status.
- `AUTH_PROFILE_CACHE` can cache role data for 60 seconds. It cannot be used as
  the authority for feature access or immediate role-change revocation.
- There is no custom access-token issuer, `actualRole`/`activeRole` handling,
  switch revocation lookup, or recent-reauth proof. Existing auth tokens are
  Supabase JWTs. Re-auth routes must not confuse local Flutter MPIN unlock
  (which is not a server assertion) with proof verified by the backend.
- `backend/src/routes/auth.ts` supports password sign-in, refresh-cookie /
  mobile refresh-token flows, logout, and MPIN hash storage. The existing MPIN
  routes save/delete an HMAC digest but do not verify a submitted MPIN for
  sensitive operations.
- `backend/src/routes/adminAccess.ts` and `adminExtended.ts` implement parts
  of admin/vendor approval and admin activation. Admin approval is represented
  on `profiles`; vendor onboarding also uses vendor records and verification.
  No dispatcher-specific approval screen/table was found. Dispatcher
  promotion therefore needs an explicit pending-state/approval path; it must
  not grant operational access immediately.
- `backend/supabase/001_initial.sql` defines `profiles`, `vendors`, `vehicles`,
  `drivers`, `bookings`, `order_fulfilments`, `payments`, notifications, and
  generic `audit_logs`. The repository uses Supabase/Postgres RPCs for
  database access; no existing portable row-lock/transaction role-change
  operation was found. A correct role mutation needs a forward-only migration
  and one server-side transaction/RPC, not a series of client calls.
- `backend/src/server.ts` mounts the API and authenticates Socket.IO handshakes.
  The current socket flow joins `customer:<id>` before role context is loaded,
  then joins admin/vendor rooms based on the stored profile. It has no switched
  token or per-request revocation check.
- Existing activity and user notifications use `audit_logs`, realtime rooms,
  in-app notifications, and booking email/WhatsApp services. The requested
  append-only switch/role-change record has stricter fields/outcomes than the
  generic request audit.

### Web client

- `src/stores/authStore.ts` stores the signed-in user and in-memory access
  token; only the user profile is persisted in per-tab `sessionStorage`.
- `src/api/client.ts` adds the current bearer token, refreshes the normal
  Supabase session on 401, and retries eligible GET requests. Switched tokens
  must bypass refresh and must not silently restore admin credentials.
- `src/services/realtime.ts` reconnects Socket.IO when the access token changes
  and refreshes the session on auth failure.
- `src/components/ScreenRenderer.tsx`, `src/routing/useAppNavigation.ts`, and
  `src/screens/WorkspaceScreen.tsx` derive workspace access/navigation from
  the user's current role. The workspace top bar/profile dialog is the
  appropriate role-switcher/banner surface.
- `src/screens/AdminAccessRequestsScreen.tsx` is the current “Admin Users”
  screen, but it lists admin access requests/accounts, not all users. It must
  retain that flow while adding the role-change list/history and wizard.
- There is no existing password re-authentication dialog or server-issued
  re-auth proof flow. Password login exists in `src/api/auth.ts`; a new
  short-lived, single-use proof flow is required.

### Flutter client

- `lib/services/api/api_core.dart` attaches and persists the normal access and
  refresh tokens using `flutter_secure_storage`; it automatically refreshes
  sessions. A switched token must be transient in memory, must not be written
  as the normal persisted token, and must never be refreshed.
- `lib/app/app_controller.dart` owns sign-in, session persistence, role-bound
  realtime setup, vendor offline queue, and lifecycle. `HomeShell` and
  `role_tabs.dart` derive screens from `SessionUser.role`.
- `lib/services/realtime_service.dart` reads the persisted token for socket
  authentication and reconnect. It must use the transient token and respond
  to role/session revocation.
- `lib/screens/home/shell/menu_screen.dart` is the admin menu/profile surface;
  `lib/screens/home/home_shell.dart` owns the app bar and role tabs.
- `lib/screens/admin/admin_users_screen.dart` currently manages admin access
  requests/accounts only. It must retain the existing approval behavior while
  adding all-user role management/history.
- `lib/app/providers.dart` and `lib/services/api/admin_api.dart` already expose
  a provider/API read for both backend feature flags. Flutter biometric/MPIN
  unlock is local device authentication and cannot by itself prove recent
  identity to the backend.

## Exact planned files

The implementation will be limited to the following files. New files are
marked `(new)`; test files are listed with their feature area. If inspection
during implementation reveals another necessary file, update this audit
before changing it.

### Shared documentation and contract

- `ROLE_MANAGEMENT/00-audit.md` (new)
- `ROLE_MANAGEMENT/api-contract.md`
- `ROLE_MANAGEMENT/decisions.md`
- `ROLE_MANAGEMENT/testing.md`
- `README.md`

### Backend

- `backend/src/services/featureFlags.ts`
- `backend/src/services/featureFlags.test.ts`
- `backend/src/middleware/auth.ts`
- `backend/src/middleware/auth.test.ts`
- `backend/src/types/express.d.ts`
- `backend/src/server.ts`
- `backend/src/routes/auth.ts`
- `backend/src/routes/adminAccess.ts`
- `backend/src/routes/adminExtended.ts`
- `backend/src/routes/adminExtended.test.ts`
- `backend/src/routes/adminRoleFeatures.ts` (new)
- `backend/src/routes/adminRoleFeatures.test.ts` (new)
- `backend/src/routes/adminAccess.test.ts`
- `backend/src/routes/partner.test.ts`
- `backend/src/routes/auth.mpin.test.ts`
- `backend/src/config.guard.test.ts`
- `backend/src/services/authCache.ts`
- `backend/src/services/realtime.ts`
- `backend/src/services/realtime.test.ts`
- `backend/src/services/roleSwitchSessions.ts` (new)
- `backend/src/services/roleSwitchSessions.test.ts` (new)
- `backend/src/services/roleManagement.ts` (new)
- `backend/src/services/roleManagement.test.ts` (new)
- `backend/supabase/migrations/004_admin_role_management.sql` (new)
- `backend/src/config.ts`
- `backend/.env.example`

The existing config route and client flag readers already expose the two
server-controlled flags and need no code change unless the contract tests
identify a discrepancy.

### Web

- `src/api/auth.ts`
- `src/api/client.ts`
- `src/api/adminRoleFeatures.ts` (new)
- `src/stores/authStore.ts`
- `src/services/realtime.ts`
- `src/components/ScreenRenderer.tsx`
- `src/app/AppShell.tsx`
- `src/screens/WorkspaceScreen.tsx`
- `src/screens/AdminAccessRequestsScreen.tsx`
- `src/screens/AdminRoleManagementPanel.tsx` (new)
- `src/screens/AdminRoleFeatures.test.tsx` (new)
- `src/api/adminRoleFeatures.test.ts` (new)

The existing shared flag parser and feature-flag query already include both
keys; they will be changed only if verification shows they do not fail closed.

### Flutter

- `lib/models/session.dart`
- `lib/services/api/api_transport.dart`
- `lib/services/api/api_core.dart`
- `lib/services/api/auth_api.dart`
- `lib/services/api/admin_api.dart`
- `lib/services/api_client.dart`
- `lib/services/realtime_service.dart`
- `lib/app/app_controller.dart`
- `lib/app/providers.dart`
- `lib/screens/home/home_shell.dart`
- `lib/screens/home/shell/menu_screen.dart`
- `lib/screens/admin/admin_users_screen.dart`
- `lib/screens/admin/admin_role_management_screen.dart` (new)
- `test/api_client_contract_test.dart`
- `test/admin_role_switch_test.dart` (new)
- `test/admin_role_management_screen_test.dart` (new)

## Primary implementation risks and constraints

1. Supabase-issued JWTs are not currently minted by this backend. Switch
   tokens need a separate server signature and strict verification, server-side
   revocation/expiry, no refresh path, and a database re-check of the real
   admin on every request.
2. The only configured MPIN server operation stores an HMAC, while the
   Flutter unlock verifies locally. A client cannot submit a claim of local
   biometric success as proof. Sensitive actions need an explicit backend
   proof mechanism and the web/mobile re-auth UX must share its semantics.
3. There is no persisted dispatcher approval workflow today. Promoting to a
   dispatcher must remain pending until an approver can complete the existing
   review process; otherwise it would bypass the requirement.
4. A single transaction must preserve customer history while deactivating
   role-specific records and checking open bookings/fulfilments/unsettled
   payments. The deployed schema must be backed up and the migration must not
   be applied automatically or against production without approval.
5. Role change must invalidate normal Supabase refresh sessions, any switch
   token, cached role/vendor lookups, and existing sockets. Local JWT
   verification and Redis/cache configuration can otherwise leave stale
   privileges alive.
6. View-as cannot impersonate a real customer/vendor. Until isolated sandbox
   data is available, the safe implementation choice is a clearly labelled,
   read-only role view; all mutations are rejected while switched. This avoids
   real-user access and leaves the admin's persisted profile/role untouched.
7. Admin-to/from-admin changes require a second identity confirmation,
   approval, last-active-admin protection, and notification to other active
   admins. Neither the UI nor an optimistic preflight query is sufficient;
   those checks must be repeated transactionally under a lock.
8. Realtime revocation must be verified for multiple clients/instances. A
   switch is per browser/app session; role changes and user suspension are
   global to the affected account.

## Implementation update (backend in progress)

- Added the backend feature-token/re-auth/session checks, role feature routes,
  role-change RPC migration, audit/history storage, and Socket.IO revocation
  paths in the files listed under Backend above.
- Extended `backend/src/routes/adminExtended.ts` so pending dispatcher and
  promoted-admin profiles use the existing Admin Accounts approval endpoint;
  promotions remain pending and are not auto-approved.
- Targeted backend lint passed. Six focused test files passed (44 tests) before
  the role-preview contract was made transition-specific; rerun validation
  after that change. No database migration has been applied or integration
  tested. Web and Flutter work has not started.
- The database RPC is intentionally PostgreSQL-specific to use one locked
  transaction and Supabase refresh-session revocation. A future MySQL port
  requires a separate implementation behind the same service contract.
- Before enabling either flag, production still requires staged migration
  validation, API/client completion, full automated tests, and operational
  approval. Keep both flags off.

