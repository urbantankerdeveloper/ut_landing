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
