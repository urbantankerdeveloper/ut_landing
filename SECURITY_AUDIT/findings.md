# Security Findings

This file records confirmed and open findings. No production testing or exploitation has been performed.

## FND-P1-001 - Environment files are tracked

- **Severity:** Low
- **Affected files:** [`.env.development`](/D:/urban/ut_landing/.env.development), [`.env.production`](/D:/urban/ut_landing/.env.production), [`.gitignore`](/D:/urban/ut_landing/.gitignore)
- **Exploit:** A contributor or external repository reader can recover configuration values and keys committed to Git history.
- **Safe PoC:** `git ls-files -- '.env*'` reports `.env.development` and `.env.production` as tracked.
- **Impact:** The current files contain a public Google Maps key and Supabase project reference, not confirmed server secrets. Tracking environment files creates future secret-leak risk.
- **Exact fix:** Remove both environment files from Git tracking and keep all `.env*` files ignored except `.env.example`.
- **Status:** Fixed in code on `security/pentest-hardening`; rotate any real key if it was ever committed to server-side environment variables or provider secrets.

## FND-P1-002 - Production bundle lacked server-secret guard

- **Severity:** Medium
- **Affected files:** [`verify-bundle.mjs`](/D:/urban/ut_landing/scripts/verify-bundle.mjs)
- **Exploit:** A server-only secret could be accidentally referenced by `VITE_*` or bundled into `dist/assets` without failing the build.
- **Safe PoC:** Search `dist/assets` and `src/` for `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_SECRET`, `OTP_HMAC_SECRET`, provider passwords/tokens or private-key PEM markers. No confirmed match was found in this audit.
- **Impact:** A later accidental bundling change could expose provider or database credentials to every visitor.
- **Exact fix:** Extend `npm run build` bundle verification with explicit denylist patterns for server credentials and private-key material.
- **Status:** Fixed in code and re-tested by the build.

## FND-P2-001 - Email signup could complete without phone verification

- **Severity:** High
- **Affected files:** [`auth.ts`](/D:/urban\ut_landing\backend\src\routes\auth.ts:1120), [`auth.ts`](/D:/urban\ut_landing\backend\src\routes\auth.ts:1479)
- **Exploit:** Call `POST /api/auth/signup`, then call `POST /api/auth/email/verify-otp` with only the email challenge and omit `phone`, `phoneChallengeId`, and `phoneOtp`. The verification route could mark an unverified signup profile and create a usable session.
- **Safe PoC:** Automated regression sends email verification without any phone challenge; the route now returns `400` and does not confirm or sign in the account.
- **Impact:** Registration could bypass the mandatory phone verification step and associate an account with an unverified phone.
- **Exact fix:** Require a matching phone challenge for unverified signup profiles, bind signup phone challenges to the created account, and verify with the account-scoped consume and mark functions.
- **Status:** Fixed and covered by `auth.email-otp.test.ts`.

## FND-P2-002 - Local JWT verification did not constrain issuer or audience

- **Severity:** High
- **Affected files:** [`auth.ts`](/D:/urban\ut_landing\backend\src\middleware\auth.ts:12)
- **Exploit:** When local JWT verification is enabled, a correctly signed Supabase-compatible token with omitted issuer/audience context could reach the fallback or verifier path instead of being rejected under the exact application configuration.
- **Safe PoC:** Middleware regression asserts that `jwtVerify` receives issuer, audience and required `sub`, `exp`, `aud`, `iss` claims.
- **Impact:** JWT confusion or weak claim validation could broaden authenticated access.
- **Exact fix:** Configure `jose.jwtVerify` with Supabase's exact issuer and `authenticated` audience, and require the security claims.
- **Status:** Fixed and covered by `auth.test.ts`.

## FND-P3-001 - Public signup could self-promote to admin

- **Severity:** Critical
- **Affected files:** [`auth.ts`](/D:/urban\ut_landing\backend\src\routes\auth.ts:1378)
- **Exploit:** Send `role: "admin"` in `POST /api/auth/signup`. The route previously created the auth and profile records with that role without checking `ADMIN_REGISTRATION_KEY`.
- **Safe PoC:** Regression sends wrong/missing admin key and expects `403`; no auth user is created.
- **Impact:** Immediate administrator account creation could expose every admin endpoint and sensitive customer/vendor data.
- **Exact fix:** Require an exact timing-safe match against server-only `ADMIN_REGISTRATION_KEY` for admin role creation, and copy only the server-selected role into auth app metadata.
- **Status:** Fixed and covered by `auth.auth.test.ts` and `auth.email-otp.test.ts`.

## FND-P3-002 - Admin notification read mutation lacked recipient ownership

- **Severity:** Medium
- **Affected files:** [`adminExtended.ts`](/D:/urban\ut_landing\backend\src\routes\adminExtended.ts:112)
- **Exploit:** An admin could change a notification's `read_at` state by guessing or obtaining another notification ID.
- **Safe PoC:** Route now scopes `.eq('recipient_id', request.authUser.id)` and returns `404` when no owned notification exists.
- **Impact:** Cross-account notification-state tampering.
- **Exact fix:** Add recipient ownership to the update predicate and reject missing owned rows.
- **Status:** Fixed in code.

## FND-P4-001 - Upload MIME and extension mismatches were not enforced

- **Severity:** Medium
- **Affected files:** [`uploads.ts`](/D:/urban\ut_landing\backend\src\routes\uploads.ts:15), [`uploads.auth.test.ts`](/D:/urban\ut_landing\backend\src\routes\uploads.auth.test.ts)
- **Exploit:** Request a signed document upload with a permitted extension while declaring an incompatible MIME type, then store executable or misleading content under that path.
- **Safe PoC:** Unit test rejects PDF-to-`.exe` and PNG-to-`.pdf` mismatches.
- **Impact:** Users or administrators could be exposed to disguised or executable file content, and private document classification could be bypassed.
- **Exact fix:** Add a server-side allowlist mapping MIME types to exact extensions and reject mismatches before creating a signed upload URL.
- **Status:** Fixed and covered by `uploads.auth.test.ts`.

## FND-P4-002 - Partner document metadata accepted arbitrary MIME labels

- **Severity:** Low
- **Affected files:** [`partner.ts`](/D:/urban\ut_landing\backend\src\routes\partner.ts:33)
- **Exploit:** Submit a partner application with fabricated `type` values for uploaded document paths.
- **Safe PoC:** Zod partner application schema now accepts only the same six server MIME types used for signed document uploads.
- **Impact:** Invalid metadata could confuse document review and storage validation.
- **Exact fix:** Replace unrestricted document `type` strings with the upload MIME allowlist.
- **Status:** Fixed in code.
