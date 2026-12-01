# Admin role features test record

## Automated checks at this checkpoint

| Area | Check | Result |
| --- | --- | --- |
| Backend | Feature flag defaults, overrides, and invalid-value validation | Passed (4 tests) |
| Backend | Full suite and TypeScript production build | Passed (562 tests; build succeeded) |
| Backend | Admin authorization, approval state, reauth, switch revocation, role preview/audit, token expiry/logout | Passed (562 tests; lint/build succeeded) |
| Backend | Role RPC transaction, open work, race/undo/database integration | Migration not applied; integration tests not run |
| Web | Shared config parser accepts both flag keys | Passed (2 tests) |
| Web | Full lint, tests, and production build | Passed (116 tests; lint/build succeeded) |
| Web | Switcher/banner, role-change preview/confirmation/history/errors | Implemented; component-level interaction tests remain |
| Flutter | Shared config endpoint returns both flag keys | Passed (1 contract test) |
| Flutter | Full analysis and test suite | Passed (`flutter analyze`; 370 passed, 5 skipped) |
| Flutter | Switcher/banner, role-change preview/confirmation/history/errors | Implemented; widget interaction tests remain |
| Android | Debug APK build | Passed (`flutter build apk --debug`) |
| Android | Device/widget parity | Not run |
| iOS | Device/widget parity | Not run; requires macOS/Xcode |

## Manual matrix (run only after implementation)

For each client (web, Android, iOS), exercise each signed-in account below with
both feature flags independently off and on:

| Account | View-as visibility/access | Role management visibility/access |
| --- | --- | --- |
| Approved active admin | Test start/stop/status and role flows | Test list, preview, change, history, undo |
| Customer | No UI; every endpoint returns 403 | No UI; every endpoint returns 403 |
| Vendor | No UI; every endpoint returns 403 | No UI; every endpoint returns 403 |
| Dispatcher | No UI; every endpoint returns 403 | No UI; every endpoint returns 403 |
| Pending/unapproved admin | No UI; every endpoint returns 403 | No UI; every endpoint returns 403 |
| Suspended/inactive admin | No UI; every endpoint returns 403 | No UI; every endpoint returns 403 |
| Forged role/switch claims | Reject forged token; no socket room join | Reject forged token; no mutation |

Additional required cases: recent reauth older than five minutes; each
restricted action while switched; switch expiry and stop; nested switching;
two client sessions with distinct switch IDs; independent stop; cold start;
role-change history and audit denial rows; self-role change; last-admin
demotion; admin second confirmation and second-admin notification; open work
and unsettled payment blocking; two admins racing; session/socket revocation
for web and mobile; mass-assignment on registration/profile APIs; IDOR across
user IDs; undo before/after 24 hours; OTP verification status preservation;
vendor/dispatcher/admin approval remains pending; all data preservation.

Record device/browser version, account role/approval status, flag values,
expected and actual response/status/message, and pass/fail for every case.
Do not treat UI-only tests as evidence of server authorization.
