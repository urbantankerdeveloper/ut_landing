# Security Audit Summary

## Status

Phase 0 (recon and threat model) is complete. No exploit or fix has been claimed at this phase.

## Findings by severity

| Severity | Count |
|---|---:|
| Critical | 1 |
| High | 0 |
| Medium | 4 |
| Low | 2 |
| High | 3 |
| Info | 0 |
| Open | 0 |
| Fixed | 10 |

## Phase 1 notes

- Confirmed no server-only secret was found in source or generated frontend bundles.
- The tracked `.env.development` and `.env.production` files were removed from Git tracking.
- Google Maps and Firebase API keys are public client identifiers, but they must remain restricted in provider consoles.
- Signing keystores and `key.properties` are not tracked; the Flutter worktree's existing keystore remains ignored.

## Manual actions

1. Restrict the Google Maps key by Android package/SHA-1, iOS bundle ID and exact web HTTP referrers.
2. Confirm the Razorpay live key secret and webhook secret exist only in backend environment variables.
3. Rotate any provider credential if it was ever placed in a real committed `.env`, source file or build artifact.

## Final verification

- Backend: 62 test files, 509 tests passed.
- Web: 25 test files, 95 tests passed.
- Web lint and production build passed.
- Flutter: full test suite passed and `flutter analyze` reported no issues.
- Backend and web production dependency audits found 0 vulnerabilities.
- No public source maps or public environment/signing files were found in generated deployment artifacts.

## Phase 9 manual actions

1. Verify Google Maps restrictions in the Google Cloud console.
2. Verify Razorpay test/live key separation and webhook secret configuration.
3. Set `REDIS_URL` to a TLS-protected instance before horizontal scaling.
4. Restrict Supabase service-role and storage access to server-only environments.
5. Confirm Render and Hostinger environment variables, CORS origins and HTTPS redirects.

## Phase 2 notes

- OTP challenges use HMAC-stored codes, SQL attempt counters, expiry checks and five-attempt limits.
- Phone and email verification are now enforced for signup account completion.
- Signup phone challenges are bound to the created account.
- JWT local verification now requires issuer, audience and standard claims.
- Refresh cookies are HttpOnly; mobile refresh tokens are returned only for the exact `mobile` platform header.

## Phase 3 notes

- Public admin signup now requires the server-only `ADMIN_REGISTRATION_KEY`.
- Admin notification updates are scoped to the authenticated recipient.

## Phase 4 notes

- No raw SQL string-building, `dangerouslySetInnerHTML`, XSS sink or URL-controlled SSRF fetch was found.
- Upload paths remain traversal-resistant and private.
- General and partner upload MIME/extension metadata is now allowlisted.

## Phase 5 notes

- Razorpay booking and checkout amounts are server-derived and compared with captured payment entities.
- Webhook signatures use raw bodies and timing-safe comparison.
- Wallet top-up verification now confirms the captured payment entity and exact amount.
- Refund and top-up inputs reject sub-paise precision.
