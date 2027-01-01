import { config as loadEnv } from 'dotenv'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { corsOriginProblem } from './lib/corsOrigins.js'
import { resolveFeatureFlags } from './services/featureFlags.js'

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..')
loadEnv({ path: resolve(backendDirectory, '.env.local') })
loadEnv({ path: resolve(backendDirectory, '.env') })

const optionalSecret = z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).optional())
const optionalEmail = z.preprocess((value) => value === '' ? undefined : value, z.string().email().optional())
const socketTransportsSchema = z.string()
  .default('polling,websocket')
  .transform((value) => value.split(',').map((transport) => transport.trim()))
  .pipe(
    z.array(z.enum(['polling', 'websocket']))
      .min(1)
      .refine((transports) => new Set(transports).size === transports.length, 'SOCKET_TRANSPORTS must not contain duplicates'),
  )
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production'], { error: 'NODE_ENV must be set to development, test, or production (see backend/.env.example)' }),
  PORT: z.coerce.number().default(8080),
  LOG_LEVEL: z.enum(['error', 'warn', 'success', 'info', 'debug']).default('info'),
  SOCKET_TRANSPORTS: socketTransportsSchema,
  FRONTEND_ORIGIN: z.string().default('http://localhost:5173').transform((value) => value.replace(/\/+$/, '')),
  CORS_ORIGINS: z.string().optional(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  SUPABASE_SECRET_KEY: z.string().min(1).optional(),
  SUPABASE_DB_URL: z.string().url().optional(),
  DB_SSL_CA: optionalSecret,
  REDIS_URL: z.string().url().optional(),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_SECURE: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().default(true)),
  SMTP_USER: optionalEmail,
  SMTP_PASSWORD: optionalSecret,
  EMAIL_PROVIDER: z.enum(['smtp', 'resend']).optional(),
  RESEND_API_KEY: optionalSecret,
  MAIL_FROM: optionalEmail,
  TWILIO_ACCOUNT_SID: optionalSecret,
  TWILIO_AUTH_TOKEN: optionalSecret,
  TWILIO_FROM_NUMBER: optionalSecret,
  SMS_PROVIDER: z.enum(['msg91', 'twilio']).default('msg91'),
  ADMIN_NOTIFY_EMAILS: z.string().default('maneesh@urbantanker.com'),
  ADMIN_WHATSAPP_NUMBERS: z.string().default('+918220015521'),
  ADMIN_NOTIFY_EMAIL_ENABLED: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().default(true)),
  ADMIN_NOTIFY_WHATSAPP_ENABLED: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().default(true)),
  ADMIN_NOTIFY_DEV_MODE: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().optional()),
  ADMIN_NOTIFY_FROM_NAME: z.string().default('Urban Tanker'),
  ADMIN_NOTIFY_FROM_EMAIL: optionalEmail,
  WHATSAPP_ACCESS_TOKEN: optionalSecret,
  WHATSAPP_PHONE_NUMBER_ID: optionalSecret,
  WHATSAPP_GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v22.0'),
  WHATSAPP_APP_SECRET: optionalSecret,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: optionalSecret,
  WHATSAPP_TEMPLATE_BOOKING_CONFIRMED: z.string().default('ut_admin_booking_confirmed'),
  WHATSAPP_TEMPLATE_BOOKING_PARTNER_ASSIGNED: z.string().default('ut_admin_partner_assigned'),
  WHATSAPP_TEMPLATE_BOOKING_DISPATCHED: z.string().default('ut_admin_booking_dispatched'),
  WHATSAPP_TEMPLATE_BOOKING_CANCELLED: z.string().default('ut_admin_booking_cancelled'),
  WHATSAPP_TEMPLATE_BOOKING_REASSIGNED: z.string().default('ut_admin_booking_reassigned'),
  WHATSAPP_TEMPLATE_BOOKING_RESCHEDULED: z.string().default('ut_admin_booking_rescheduled'),
  WHATSAPP_TEMPLATE_PARTNER_REJECTED: z.string().default('ut_admin_partner_rejected'),
  WHATSAPP_TEMPLATE_BOOKING_UNASSIGNED: z.string().default('ut_admin_booking_unassigned'),
  WHATSAPP_TEMPLATE_TRIP_BREAKDOWN: z.string().default('ut_admin_trip_breakdown'),
  WHATSAPP_TEMPLATE_TRIP_ACCESS_ISSUE: z.string().default('ut_admin_trip_access_issue'),
  WHATSAPP_TEMPLATE_BOOKING_DELIVERED: z.string().default('ut_admin_booking_delivered'),
  WHATSAPP_TEMPLATE_PAYMENT_FAILED: z.string().default('ut_admin_payment_failed'),
  WHATSAPP_TEMPLATE_REFUND_UPDATED: z.string().default('ut_admin_refund_updated'),
  // Combirds WABA campaign API. Campaign names must match active API campaigns in the Combirds dashboard.
  COMBIRDS_WABA_API_KEY: optionalSecret,
  COMBIRDS_WABA_CAMPAIGN_NAME: optionalSecret,
  COMBIRDS_WABA_SOURCE: z.string().default('urban-tanker-backend'),
  COMBIRDS_WABA_ENDPOINT: z.url().default('https://backend.api-wa.co/campaign/combirds/api/v2'),
  COMBIRDS_WABA_BUTTONS_JSON: z.string().default('[]'),

  // Optional Combirds button parameters, e.g. [{"type":"button","sub_type":"url","index":0,"parameters":[{"type":"text","text":"{{otp}}"}]}].
  COMBIRDS_CAMPAIGN_USER_NAME: optionalSecret,
  COMBIRDS_CAMPAIGN_USER_REGISTRATION_OTP: optionalSecret,
  COMBIRDS_CAMPAIGN_BOOKING_VERIFICATION_OTP: optionalSecret,
  COMBIRDS_CAMPAIGN_GUEST_BOOKING_CONFIRMATION: optionalSecret,
  COMBIRDS_CAMPAIGN_BOOKING_STATUS_UPDATE: optionalSecret,
  COMBIRDS_CAMPAIGN_BOOKING_TRACKING_ACTIVE: optionalSecret,
  COMBIRDS_CAMPAIGN_BOOKING_TRACKING_TERMINAL: optionalSecret,
  COMBIRDS_CAMPAIGN_VENDOR_ACCEPTANCE: optionalSecret,
  COMBIRDS_CAMPAIGN_DELIVERY_CONFIRMATION: optionalSecret,
  COMBIRDS_CAMPAIGN_DELIVERY_OTP: optionalSecret,
  COMBIRDS_CAMPAIGN_COD_SWITCHED_TO_ONLINE: optionalSecret,
  COMBIRDS_CAMPAIGN_COD_REVERTED_TO_CASH: optionalSecret,
  COMBIRDS_CAMPAIGN_ADMIN_BOOKING_CONFIRMED: optionalSecret,
  COMBIRDS_CAMPAIGN_ADMIN_PARTNER_ASSIGNED: optionalSecret,
  COMBIRDS_CAMPAIGN_ADMIN_DISPATCHED: optionalSecret,
  
  MSG91_AUTH_KEY: optionalSecret,
  MSG91_TEMPLATE_ID_USER_REGISTRATION_OTP: optionalSecret,
  MSG91_TEMPLATE_ID_BOOKING_VERIFICATION_OTP: optionalSecret,
  MSG91_TEMPLATE_ID_GUEST_BOOKING_CONFIRMATION: optionalSecret,
  MSG91_TEMPLATE_ID_BOOKING_STATUS_UPDATE: optionalSecret,
  MSG91_TEMPLATE_ID_VENDOR_ACCEPTANCE: optionalSecret,
  MSG91_TEMPLATE_ID_DELIVERY_CONFIRMATION: optionalSecret,
  MSG91_TEMPLATE_ID_DELIVERY_OTP: optionalSecret,
  MSG91_TEMPLATE_ID_COD_SWITCHED_TO_ONLINE: optionalSecret,
  MSG91_TEMPLATE_ID_COD_REVERTED_TO_CASH: optionalSecret,
  USE_DEFAULT_VERIFICATION_CODE: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().default(false)),
  REQUIRE_BOOKING_PHONE_VERIFICATION: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().default(true)),
  PHONE_VERIFY_DIALOG_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  PHONE_VERIFY_REQUIRED_AFTER: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().datetime({ offset: true }).optional(),
  ),
  MULTI_SERVICE_ORDERS_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  MULTI_SERVICE_MAX_SERVICES: z.coerce.number().int().min(1).max(20).default(5),
  BUNDLE_PRIORITY_SECONDS: z.coerce.number().int().min(0).max(86_400).default(0),
  DRIVER_OFFER_TTL_SECONDS: z.coerce.number().int().min(15).max(300).default(30),
  NO_VENDOR_ESCALATION_MINUTES: z.coerce.number().int().min(1).max(10_080).default(30),
  UNASSIGNED_ALERT_MINUTES: z.coerce.number().int().min(1).max(10_080).default(10),
  FULFILMENT_DELIVERY_CHARGE_PAISE: z.coerce.number().int().min(0).max(10_000_000).default(0),
  FULFILMENT_MINIMUM_CHARGE_PAISE: z.coerce.number().int().min(0).max(10_000_000).default(0),
  BUNDLE_DISCOUNT_PAISE: z.coerce.number().int().min(0).max(10_000_000).default(0),
  MULTI_SERVICE_MIN_APP_VERSION: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.1.0'),
  DEFAULT_VERIFICATION_CODE: z.string().regex(/^\d{6}$/, 'DEFAULT_VERIFICATION_CODE must be a 6-digit code').default('123456'),
  RAZORPAY_KEY_ID: optionalSecret,
  RAZORPAY_KEY_SECRET: optionalSecret,
  RAZORPAY_WEBHOOK_SECRET: optionalSecret,
  ADMIN_REGISTRATION_KEY: optionalSecret,
  VAPID_PUBLIC_KEY: optionalSecret,
  VAPID_PRIVATE_KEY: optionalSecret,
  ONESIGNAL_APP_ID: optionalSecret,
  ONESIGNAL_REST_API_KEY: optionalSecret,
  ANALYTICS_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  ANALYTICS_ANONYMIZE_AFTER_DAYS: z.coerce.number().int().positive().default(7),
  OTP_HMAC_SECRET: z.string().min(32, 'OTP_HMAC_SECRET must be at least 32 characters').optional(),
  // Keep-alive must stay above the load balancer's idle timeout, or reused connections get reset (502s).
  HTTP_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(65_000),
  HTTP_HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(66_000),
  HTTP_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  EXTERNAL_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
  SLOW_REQUEST_MS: z.coerce.number().int().nonnegative().default(800),
  CATALOG_CACHE_TTL_SECONDS: z.coerce.number().int().nonnegative().default(60),
  APPLIED_GST_PERCENTAGE: z.coerce.number({ error: 'APPLIED_GST_PERCENTAGE must be a number from 0 to 100 (see backend/.env.example)' }).min(0).max(100).default(18),
  TEST_PRICING_ENABLED: z.preprocess((value) => value === undefined ? undefined : value === 'true', z.boolean().default(false)),
  FEATURE_FLAGS_JSON: z.string().default('{}'),
  WALLET_ENABLED: z.enum(['true', 'false']).optional(),
})
// Blank values (for example SUPABASE_SECRET_KEY= in .env.example) mean "not set".
const environment = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key, value === '' ? undefined : value]))
const result = schema.safeParse(environment)
if (!result.success) {
  const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
  throw new Error(`Invalid backend configuration (${problems}). Copy backend/.env.example to backend/.env and fill in the values, or set them in the host environment.`)
}
const parsed = result.data
const featureFlags = resolveFeatureFlags(
  parsed.FEATURE_FLAGS_JSON,
  parsed.WALLET_ENABLED === undefined
    ? undefined
    : parsed.WALLET_ENABLED === 'true',
)
const serviceRoleKey = parsed.SUPABASE_SERVICE_ROLE_KEY ?? parsed.SUPABASE_SECRET_KEY
const emailProvider = parsed.EMAIL_PROVIDER ?? (
  parsed.NODE_ENV === 'production' && parsed.RESEND_API_KEY ? 'resend' : 'smtp'
)
if (!serviceRoleKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SECRET_KEY is required. Copy backend/.env.example to backend/.env and fill in the values.')
if (parsed.NODE_ENV === 'production' && !parsed.FRONTEND_ORIGIN.startsWith('https://')) {
  throw new Error('FRONTEND_ORIGIN must use HTTPS in production. For local runs set NODE_ENV=development in backend/.env.local.')
}
if (parsed.NODE_ENV === 'production' && parsed.USE_DEFAULT_VERIFICATION_CODE) {
  throw new Error('USE_DEFAULT_VERIFICATION_CODE must be false in production. For local runs set NODE_ENV=development in backend/.env.local.')
}
if (parsed.NODE_ENV === 'production' && parsed.SUPABASE_DB_URL && !parsed.DB_SSL_CA) {
  throw new Error('DB_SSL_CA is required in production so the database TLS certificate is verified. For local runs set NODE_ENV=development in backend/.env.local.')
}
if (parsed.NODE_ENV === 'production' && parsed.TEST_PRICING_ENABLED) {
  throw new Error('TEST_PRICING_ENABLED must be false in production. It charges every service ₹1 with no GST.')
}
if (parsed.NODE_ENV === 'production' && parsed.REDIS_URL && !parsed.REDIS_URL.startsWith('rediss://')) {
  throw new Error('REDIS_URL must use the rediss:// (TLS) scheme in production.')
}
const corsOrigins = (parsed.CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim().replace(/\/+$/, '')).filter(Boolean)
const corsProblem = corsOriginProblem(corsOrigins, parsed.NODE_ENV)
if (corsProblem) throw new Error(`${corsProblem}. Fix CORS_ORIGINS in the host environment.`)
const otpHmacSecret = parsed.OTP_HMAC_SECRET ?? (parsed.NODE_ENV === 'production' ? undefined : 'development-only-otp-secret-do-not-use-in-production')
if (!otpHmacSecret) throw new Error('OTP_HMAC_SECRET (32+ characters) is required in production.')
export const config = {
  ...parsed,
  ADMIN_NOTIFY_DEV_MODE: parsed.ADMIN_NOTIFY_DEV_MODE ?? parsed.NODE_ENV === 'development',
  featureFlags,
  EMAIL_PROVIDER: emailProvider,
  SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
  OTP_HMAC_SECRET: otpHmacSecret,
  MAIL_FROM: parsed.MAIL_FROM ?? parsed.SMTP_USER,
  DB_SSL_CA: parsed.DB_SSL_CA?.replace(/\\n/g, '\n'),
  CORS_ORIGINS: corsOrigins,
}
