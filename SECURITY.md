# Security Development Guidelines

## Secrets

- Never commit `.env`, `.env.local`, keystores, private keys or provider secrets.
- Use host environment variables for Supabase, Razorpay, JWT/OTP, SMTP/SMS, VAPID and OneSignal credentials.
- Only `VITE_*` public identifiers may be bundled. Never expose server-only keys in the web bundle.
- Rotate any credential that was committed, shared or placed in a build artifact.

## Authentication

- Keep OTP and email challenges short-lived, HMAC-protected and attempt-limited.
- Bind account-sensitive challenges to the authenticated user or exact account email/phone.
- Require server-side role and approval checks. Never trust `role`, `isApproved`, `status`, `amount`, `price` or `userId` from a client.
- Use HttpOnly, Secure, SameSite refresh cookies for web sessions. Keep access tokens out of persistent web storage.
- Validate JWT issuer, audience, expiry and required claims.

## Authorization and validation

- Scope every object read or mutation to the authenticated customer, vendor or authorized admin.
- Use Zod schemas and exact allowlists; reject unknown privilege fields and mass-assignment payloads.
- Use database transactions, advisory locks or conditional updates for payment, coupon, acceptance and refund races.
- Keep state transitions in a server-side state machine.

## Data and uploads

- Do not log passwords, OTP codes, access/refresh tokens, card data or full PII.
- Store private documents in private buckets and issue short-lived signed URLs.
- Validate file MIME type, extension and size. Reject traversal paths and executable content.
- Redact tracking tokens from logs and expire public tracking after delivery or cancellation.

## Deployment and dependencies

- Production must use HTTPS, verified database TLS, exact CORS origins and a Redis-backed shared limiter for multiple instances.
- Run `npm audit`, Flutter dependency scans and automated tests before release.
- Keep source maps and debug symbols out of public builds; store Dart symbol files securely.
- Review third-party script, provider console, API key restriction and backup settings after deployment.
