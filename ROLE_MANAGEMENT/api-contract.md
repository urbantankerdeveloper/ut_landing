# Admin role features API contract

The shared backend is authoritative for both `ut_landing` and
`urban_tanker_app`. Both clients read `GET /api/config/flags`; the relevant
boolean keys are `adminRoleSwitcher` and `adminRoleManagement`. Both default to
`false`. A client must hide a feature unless its flag is `true` and its real
session role is admin. A client-side check is never authorization.

## Authentication and common errors

Every feature request must authenticate the bearer token and re-check the
user's current `profiles.role`, `profiles.is_active`, and
`profiles.admin_approval_status` in the database. Only an active admin with
approval status `approved` is authorized. A switched token is not an admin
token and cannot call role-management or other admin-only routes.

Errors use `{ "code": "...", "error": "..." }`. Shared codes and wording:

| HTTP | Code | Message |
| --- | --- | --- |
| 403 | `ADMIN_REQUIRED` | `Only an approved, active admin can use this feature.` |
| 403 | `SWITCHED_MODE_RESTRICTED` | `This action is unavailable while viewing as another role.` |
| 403 | `REAUTH_REQUIRED` | `Please verify your identity again to continue.` |
| 404 | `FEATURE_DISABLED` | `This feature is currently unavailable.` |
| 409 | `LAST_ADMIN_PROTECTED` | `This change would leave no active approved admin.` |
| 409 | `OPEN_ORDERS_BLOCK` | `This user has open work. Reassign it before changing their role.` |
| 409 | `ROLE_VERSION_CONFLICT` | `This user's role changed. Refresh and try again.` |
| 409 | `UNDO_EXPIRED` | `The 24-hour undo period has expired.` |
| 422 | `INVALID_ROLE` | `Choose a valid role.` |

`FEATURE_DISABLED` must be returned as HTTP 404 when the corresponding master
flag is off. All feature endpoints require per-endpoint rate limits. Reauth
proofs must be short-lived, single-use server-verifiable assertions; clients
must never send a raw MPIN or password as `reauthProof`.

## View as

| Method and path | Request | Success response |
| --- | --- | --- |
| `POST /api/admin/role-switch/start` | `{ "targetRole": "customer\|vendor\|dispatcher", "reauthProof": "..." }` | `{ "accessToken": "...", "switchId": "...", "activeRole": "...", "expiresAt": "..." }` |
| `POST /api/admin/role-switch/stop` | `{ "switchId": "..." }` | `{ "accessToken": "...", "activeRole": "admin" }` |
| `GET /api/admin/role-switch/status` | — | `{ "switched": true, "switchId": "...", "activeRole": "...", "expiresAt": "..." }` |

The switch token lasts 30 minutes maximum, is not refreshable, and carries the
admin's real subject plus `actualRole: "admin"`, the selected `activeRole`,
`switched: true`, and a server-issued `switchId`. Starting a nested switch or
using `admin` as a target is rejected. Stop invalidates the switch ID and
returns a normal admin session token. Client sessions are isolated per client.

## Permanent role changes

| Method and path | Request | Success response |
| --- | --- | --- |
| `GET /api/admin/users` | `?search=&role=&status=&page=1&pageSize=25` | `{ "rows": [], "page": 1, "pageSize": 25, "total": 0 }` |
| `GET /api/admin/users/:id/role-change/preview` | — | `{ "user": {}, "currentRole": "...", "openOrders": [], "pendingPayments": [], "roleRecords": {}, "dataDisposition": {} }` |
| `POST /api/admin/users/:id/role-change` | `{ "newRole": "...", "reason": "...", "reauthProof": "...", "confirm": true, "identityConfirmation": "..." }` | `{ "changeId": "...", "userId": "...", "fromRole": "...", "toRole": "...", "undoUntil": "..." }` |
| `GET /api/admin/role-changes` | `?actorAdminId=&targetUserId=&fromRole=&toRole=&outcome=&page=1&pageSize=25` | `{ "rows": [], "page": 1, "pageSize": 25, "total": 0 }` |
| `POST /api/admin/role-changes/:id/undo` | `{ "reauthProof": "...", "confirm": true }` | `{ "changeId": "...", "userId": "...", "fromRole": "...", "toRole": "...", "undone": true }` |

Changing a role to or from admin additionally requires the user's exact name or
phone in `identityConfirmation`. The preview must list all affected data and
must not mutate it. The role-change operation and undo must be atomic, compare
the preview version with the locked current version, preserve customer
identity/contact/history, and invalidate every session and socket for the
affected user.

## Cross-client copy

- Switch banner: `Viewing as {Role} (Admin session) - Switch back`
- Switch back action: `Switch back`
- Role change action: `Change role`
- History screen: `Role changes`
- Undo action: `Undo role change`
- Successful switch: `You are now viewing as {Role}.`
- Successful stop: `You are back in your admin session.`
- Successful role change: `The user's role has been changed.`
- Reauth prompt: `Verify your identity to continue.`

## Implementation status

Only the flag keys and their shared config reads are implemented at this
checkpoint. The endpoints above are the agreed contract, not claims that the
routes exist. Keep both flags off until backend enforcement and both client
flows are implemented and covered by the test matrix.
