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
