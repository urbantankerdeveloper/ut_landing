# Threat Model

## Scope

- Backend: Node.js/Express/Socket.IO, mounted in `backend/src/server.ts:68-95`.
- Web: Vite/React application under `src/`.
- Mobile: Flutter application under `urban_tanker_app/lib/`.
- Data services: Supabase/PostgreSQL, Redis, Razorpay, OTP providers, storage, push notifications and analytics.
- Deployment surfaces: Render, Hostinger, public web pages and deep links.

Testing is limited to source review, local tests and staging/test credentials. Production is out of scope.

## External and internal actors

| Actor | Trust level | Capabilities |
|---|---|---|
| Anonymous visitor | Untrusted | Public pages, registration and OTP entry |
| Customer | Low | Own profile, addresses, orders, payments, invoices and tracking after sign-in |
| Vendor | Medium | Assigned orders, fleet records, documents and sales data |
| Dispatcher | Medium | Dispatch operations and notifications |
| Admin | High | Account approval, pricing, orders, payouts, reports and configuration |
| Malicious insider | High but restricted | Abuse credentials or application access |
| Payment/provider callback | External | Signed Razorpay webhook and third-party provider callbacks |

## Protected assets

- PII: names, phone numbers, email addresses, selfie photos, addresses and identity documents
- Location: live customer/vendor/driver coordinates and order tracking history
- Financial: booking prices, invoices, payments, refunds, coupons and payouts
- Authentication: passwords, OTPs, MPIN, JWT/refresh sessions and device registrations
- Authorization: role, approval status, vendor ownership and admin capabilities
- Availability: booking creation, assignment, payment and realtime infrastructure
- Secrets: database credentials, provider keys, JWT signing material and signing keystores

## API attack surface

The backend mounts route groups in `backend/src/server.ts:84-85`:

- `/api/config`
- `/api/auth`
- `/api/devices`
- `/api/dispatcher`
- `/api/public`
- `/api/service-enquiries`
- `/api/customer`
- `/api/vendor`
- `/api/admin`
- `/api/admin-access`
- `/api/payment`
- `/api/uploads`
- `/api/support`
- `/api/analytics`
- `/api/partner`

Route implementations are in `backend/src/routes/`. Authentication and role middleware are in `backend/src/middleware/auth.ts`. The Socket.IO server requires a bearer session during handshake and allows booking-room membership only for the booking customer, its assigned driver, or an admin. Customer tracking uses the authenticated `/api/customer/orders/:id/tracking` route with a booking-ownership check; the unauthenticated public token/OTP tracking API has been removed.

Primary public pages and links include marketing/services, booking, login, account and partner. `/track/:bookingId` is a sign-in-gated customer tracking route; the booking UUID is not an authorization credential.

## STRIDE

| Threat | Examples | Primary countermeasures |
|---|---|---|
| Spoofing | OTP brute force, forged JWT, replayed sessions, fake payment callbacks | Strong verification, short OTP TTL, secure signing secrets, expiry and replay checks |
| Tampering | Role/price/status mass assignment, edited booking payloads, forged delivery OTP or payment | Server-owned state, allowlisted schemas, authorization and signature verification |
| Repudiation | Missing audit trail for approvals, refunds, status changes and admin actions | Immutable append-only audit events and actor/request identifiers |
| Information disclosure | IDOR, tracking enumeration, secrets in bundles/logs, private document exposure | Object-level authorization, authenticated tracking sessions, secret separation and private storage |
| Denial of service | OTP pumping, booking races, oversized requests, expensive queries or socket event floods | Account/IP limits, bounded payloads/pagination, transactions and event budgets |
| Elevation of privilege | Customer self-approval, role mass assignment or vendor/dispatcher/admin route access | Deny-by-default middleware, schema allowlists and server-side role checks |

## Trust boundaries

1. Browser/mobile to HTTPS API
2. API to Supabase/PostgreSQL
3. API to Razorpay and OTP providers
4. Socket.IO client to authenticated rooms
5. Signed-in customer tracking route to private order/location data
6. Render/Hostinger environment to application process
7. Upload client to storage bucket

## Initial assumptions to verify

- Supabase and Redis credentials are available only to server processes.
- Razorpay public keys may be bundled, but `key_secret` and webhook secrets must not be.
- Database policies and the application role may not be sufficient alone for object-level authorization.
- Mobile local storage and Android/iOS platform settings need source and artifact verification.
