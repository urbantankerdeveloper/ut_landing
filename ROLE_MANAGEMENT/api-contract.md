# Admin role features API contract

This is the single client contract for the React/Vite web app and Flutter app.
The backend is authoritative; clients may hide features but never grant access.

## Flags and authorization

Both clients read `GET /api/config/flags`. It returns
`adminRoleSwitcher: boolean` and `adminRoleManagement: boolean`; both backend
defaults are `false`. A client shows each feature only when its respective
flag is `true` and the session is a real approved, active admin. When a feature
flag is off, every endpoint for that feature returns HTTP 404 with
`FEATURE_DISABLED`. Config errors or missing/invalid flag values fail closed.

Every feature request revalidates the token, revocation state, and current
`profiles.role`, `profiles.is_active`, and admin approval state against the
database. Only a non-switched, approved, active admin can start or manage
switches, change roles, view history, preview changes, or undo. Never trust a
role supplied by a client. Rate-limit all feature and re-auth endpoints.

Errors use `{ "code": "...", "error": "..." }`.

| HTTP | Code | Message |
| --- | --- | --- |
| 403 | `ADMIN_REQUIRED` | `Only an approved, active admin can use this feature.` |
| 403 | `SWITCHED_MODE_RESTRICTED` | `This action is unavailable while viewing as another role.` |
| 403 | `REAUTH_REQUIRED` | `Please verify your identity again to continue.` |
| 404 | `FEATURE_DISABLED` | `This feature is currently unavailable.` |
| 409 | `LAST_ADMIN_PROTECTED` | `This change would leave no active approved admin.` |
| 409 | `OPEN_ORDERS_BLOCK` | `This user has open work. Reassign it before changing their role.` |
| 409 | `SELF_ROLE_CHANGE_BLOCKED` | `You cannot change your own role.` |
| 409 | `ROLE_CHANGE_CONFLICT` | `This user's role changed. Refresh and try again.` |
| 409 | `UNDO_WINDOW_EXPIRED` | `The 24-hour undo period has expired.` |
| 409 | `ROLE_SWITCH_ALREADY_ACTIVE` | `Switch back from the active role view before starting another.` |
| 422 | `INVALID_ROLE` | `Choose a valid role.` |

Other well-defined failure codes:

| HTTP | Code | Message |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | `Check the information and try again.` |
| 401 | `INVALID_SESSION` | `Your session has expired. Sign in again.` |
| 401 | `INVALID_REAUTH_PROOF` | `Identity verification failed. Verify again to continue.` |
| 401 | `ADMIN_SESSION_EXPIRED` | `Your admin session has expired. Sign in again.` |
| 403 | `ROLE_FEATURE_TOKEN_NOT_REFRESHABLE` | `Role-view sessions cannot be refreshed. Sign in again.` |
| 403 | `ROLE_APPROVAL_PENDING` | `The role change is waiting for the required approval.` |
| 401 | `SESSION_REVOKED` | `Your session has expired. Sign in again.` |
| 404 | `USER_NOT_FOUND` | `This user could not be found.` |
| 404 | `ROLE_CHANGE_NOT_FOUND` | `This role change could not be found.` |

Re-auth proofs are issued by the server, single-use, bound to the admin,
purpose, and client, and expire within five minutes. A proof is consumed
atomically. Raw credentials are sent only to the dedicated TLS re-auth
endpoint and are never placed in `reauthProof`, logs, analytics, or audit
metadata. This release accepts password and server-verified MPIN. OTP is not
accepted until a verified challenge can be bound to the admin and purpose. A
local biometric success alone is not server-verifiable proof.

## Re-authentication proof

`POST /api/admin/role-feature-reauth`

Request:

```json
{
  "purpose": "role-switch",
  "method": "password",
  "credential": "..."
}
```

`purpose` is `role-switch`, `role-change`, or `role-change-undo`. `method` is
`password` or `mpin`; each takes the supplied `credential`.

Success: `{ "reauthProof": "...", "expiresAt": "..." }`.
The backend checks the matching feature flag, real admin approval/activity,
credential, rate limit, and existing session before issuing the proof.

## Feature A — view as

| Method and path | Request | Success response |
| --- | --- | --- |
| `POST /api/admin/role-switch/start` | `{ "targetRole": "customer\|vendor\|dispatcher", "reauthProof": "..." }` | `{ "accessToken": "...", "switchId": "...", "activeRole": "...", "expiresAt": "..." }` |
| `POST /api/admin/role-switch/stop` | `{}` | `{ "accessToken": "...", "activeRole": "admin" }` |
| `GET /api/admin/role-switch/status` | — | `{ "switched": true, "switchId": "...", "activeRole": "...", "expiresAt": "..." }` |
| `GET /api/admin/role-switch/sessions` | `?page=1&pageSize=25&outcome=&targetRole=` | `{ "rows": [], "page": 1, "pageSize": 25, "total": 0 }` |

`start` issues a new backend-signed access token with the admin's real `sub`,
`actualRole: "admin"`, `activeRole`, `switched: true`, and server-generated
`switchId`. It expires within 30 minutes and no later than the real admin
session; it cannot be refreshed. The target cannot be `admin`; nested switches
are rejected.

To keep admin credentials separate, each client retains its ordinary admin
session and the switch token is transient: web memory only; Flutter memory
only (never written as the persisted access/refresh token). Stop invalidates
the server-side switch ID and returns a normal admin access token. Expiry,
logout, password/MPIN change, role change, or admin suspension invalidates the
switch. Sessions are independent per client.

Until isolated sandbox records are available, view-as is a clearly labelled,
read-only view. It must not query or mutate another user's account or role
data. All writes in switched mode return `SWITCHED_MODE_RESTRICTED`; this is
stricter than the minimum restricted-action list and avoids writes under the
admin's real subject without a role-specific profile. This policy may be
relaxed only after a separately reviewed sandbox design.

Restricted actions return `SWITCHED_MODE_RESTRICTED`, including payment
creation/confirmation/refund and Razorpay verification/webhooks, changes to
email/phone/password/MPIN, customer delivery OTP verification, account
deletion, vendor/driver/admin approvals or rejections, role management, and
every other mutation. Real identity remains the admin for all audit records.

## Feature B — permanent role management

| Method and path | Request | Success response |
| --- | --- | --- |
| `GET /api/admin/users` | `?search=&role=&status=&page=1&pageSize=25` | `{ "rows": [], "page": 1, "pageSize": 25, "total": 0 }` |
| `GET /api/admin/users/:id/role-change/preview` | `?newRole=customer\|vendor\|dispatcher\|admin` | Preview object below |
| `POST /api/admin/users/:id/role-change` | `{ "newRole": "...", "reason": "...", "reauthProof": "...", "confirm": true, "expectedVersion": 1, "identityConfirmation": "..." }` | `{ "changeId": "...", "userId": "...", "fromRole": "...", "toRole": "...", "undoUntil": "...", "version": 2, "approvalStatus": "pending", "notificationStatus": "queued\|not-queued\|failed" }` |
| `GET /api/admin/role-changes` | `?actorAdminId=&targetUserId=&fromRole=&toRole=&page=1&pageSize=25` | `{ "rows": [], "page": 1, "pageSize": 25, "total": 0 }` |
| `POST /api/admin/role-changes/:id/undo` | `{ "reauthProof": "...", "confirm": true, "expectedVersion": 1, "identityConfirmation": "..." }` | `{ "changeId": "...", "userId": "...", "fromRole": "...", "toRole": "...", "undone": true, "version": 2, "approvalStatus": "approved", "notificationStatus": "queued\|not-queued\|failed" }` |

`newRole` is one of `customer`, `vendor`, `dispatcher`, or `admin`.
`reason` is required. `confirm` must be `true`. `expectedVersion` is the
version from the preview/list and is checked while holding the database lock.
For changes to or from admin, `identityConfirmation` must exactly match the
target user's displayed name or phone (normalized server-side).

The preview is read-only and returns:

```json
{
  "user": { "id": "...", "name": "...", "phone": "...", "status": "active" },
  "currentRole": "vendor",
  "version": 1,
  "openOrders": [],
  "pendingPayments": [],
  "linkedRecords": {
    "vendor": null,
    "driver": null,
    "vehicles": []
  },
  "dataDisposition": {
    "customerData": "preserved",
    "accountActivity": "preserved",
    "existingRoleRecords": {
      "action": "deactivated-not-deleted",
      "records": ["vendors", "drivers", "vehicles"]
    },
    "assignments": "preserved-as-history",
    "targetRoleProfile": {
      "role": "vendor",
      "action": "create-or-reset-vendor-profile",
      "status": "pending-approval"
    },
    "history": "preserved"
  }
}
```

`newRole` is required so the preview describes the selected transition. The
actual response describes the user's current records and which records will
be preserved, created pending approval, deactivated, or retained. No data is
deleted. Block role changes while active/open bookings or
fulfilments, assigned/in-progress work, or unsettled payments exist; show
`OPEN_ORDERS_BLOCK` with the shared reassign-first message. Protect the last
active approved admin and reject self-role changes. Changes and undo are
transactional, audited, re-check safeguards under lock, revoke all affected
sessions/sockets, and notify the affected user without exposing the internal
reason. Changes to/from admin notify every other active admin.

## Cross-client copy and flow

- Switcher/banner: `Viewing as {Role} (Admin session) - Switch back`
- Switch back action: `Switch back`
- Role change action: `Change role`
- History screen: `Role changes`
- Undo action: `Undo role change`
- Successful switch: `You are now viewing as {Role}.`
- Successful stop: `You are back in your admin session.`
- Successful role change: `The user's role has been changed.`
- Re-auth prompt: `Verify your identity to continue.`
- Admin confirmation prompt: `Type the user's name or phone to confirm this admin role change.`

Both clients use the same flow order: select role, load preview, enter reason,
re-authenticate, confirm (including typed identity for admin transitions),
then show success. History exposes role changes and switch sessions with the
same filters, outcomes, and undo window. Do not show any feature UI to a
non-admin or when its flag is false.
