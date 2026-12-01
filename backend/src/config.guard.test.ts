import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

const base = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k', SUPABASE_DB_URL: '', OTP_HMAC_SECRET: 'x'.repeat(32), CORS_ORIGINS: '', REQUIRE_BOOKING_PHONE_VERIFICATION: '', PHONE_VERIFY_REQUIRED_AFTER: '', PHONE_VERIFY_DIALOG_ENABLED: 'false', MULTI_SERVICE_ORDERS_ENABLED: 'false', TEST_PRICING_ENABLED: 'false' }

describe('production configuration guards', () => {
  const original = { ...process.env }
  beforeEach(() => { vi.resetModules() })
  afterEach(() => { process.env = { ...original } })

  it('refuses the fixed fallback verification code in production', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.com', USE_DEFAULT_VERIFICATION_CODE: 'true' }
    await expect(import('./config.js')).rejects.toThrow('USE_DEFAULT_VERIFICATION_CODE must be false in production')
  })

  it('requires a database CA certificate in production when a database URL is set', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.com', SUPABASE_DB_URL: 'postgresql://u:p@h:5432/db' }
    await expect(import('./config.js')).rejects.toThrow('DB_SSL_CA is required in production')
  })

  it('accepts a production config with the CA and the fallback disabled', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.com', SUPABASE_DB_URL: 'postgresql://u:p@h:5432/db', DB_SSL_CA: 'line1\\nline2' }
    const { config } = await import('./config.js')
    expect(config.DB_SSL_CA).toBe('line1\nline2')
  })

  it('keeps SMTP as the local default and selects Resend for production when configured', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'development', EMAIL_PROVIDER: '', RESEND_API_KEY: 'test-key' }
    const localConfig = await import('./config.js')
    expect(localConfig.config.EMAIL_PROVIDER).toBe('smtp')

    vi.resetModules()
    process.env = { ...original, ...base, NODE_ENV: 'production', EMAIL_PROVIDER: '', FRONTEND_ORIGIN: 'https://app.example.com', RESEND_API_KEY: 'test-key' }
    const productionConfig = await import('./config.js')
    expect(productionConfig.config.EMAIL_PROVIDER).toBe('resend')
  })

  it('requires booking phone verification by default and allows the setting to be disabled', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'test' }
    const defaultConfig = await import('./config.js')
    expect(defaultConfig.config.REQUIRE_BOOKING_PHONE_VERIFICATION).toBe(true)

    vi.resetModules()
    process.env.REQUIRE_BOOKING_PHONE_VERIFICATION = 'false'
    const disabledConfig = await import('./config.js')
    expect(disabledConfig.config.REQUIRE_BOOKING_PHONE_VERIFICATION).toBe(false)
  })

  it('accepts an ISO-8601 phone verification deadline and rejects malformed values', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'test', PHONE_VERIFY_REQUIRED_AFTER: '2026-12-01T00:00:00Z' }
    const configured = await import('./config.js')
    expect(configured.config.PHONE_VERIFY_REQUIRED_AFTER).toBe('2026-12-01T00:00:00Z')

    vi.resetModules()
    process.env.PHONE_VERIFY_REQUIRED_AFTER = 'next month'
    await expect(import('./config.js')).rejects.toThrow('Invalid backend configuration')
  })

  it('keeps multi-service orders disabled by default and validates its configuration', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'test' }
    const defaults = await import('./config.js')
    expect(defaults.config.MULTI_SERVICE_ORDERS_ENABLED).toBe(false)
    expect(defaults.config.MULTI_SERVICE_MAX_SERVICES).toBe(5)
    expect(defaults.config.BUNDLE_PRIORITY_SECONDS).toBe(0)
    expect(defaults.config.NO_VENDOR_ESCALATION_MINUTES).toBe(30)
    expect(defaults.config.FULFILMENT_MINIMUM_CHARGE_PAISE).toBe(0)
    expect(defaults.config.MULTI_SERVICE_MIN_APP_VERSION).toBe('1.1.0')

    vi.resetModules()
    process.env.MULTI_SERVICE_ORDERS_ENABLED = 'true'
    process.env.MULTI_SERVICE_MAX_SERVICES = '7'
    process.env.BUNDLE_PRIORITY_SECONDS = '45'
    const enabled = await import('./config.js')
    expect(enabled.config.MULTI_SERVICE_ORDERS_ENABLED).toBe(true)
    expect(enabled.config.MULTI_SERVICE_MAX_SERVICES).toBe(7)
    expect(enabled.config.BUNDLE_PRIORITY_SECONDS).toBe(45)

    vi.resetModules()
    process.env.MULTI_SERVICE_MAX_SERVICES = '0'
    await expect(import('./config.js')).rejects.toThrow('Invalid backend configuration')
  })

  it('reads the comma-separated CORS origin list', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.com', CORS_ORIGINS: 'https://urbantanker.com, https://www.urbantanker.com ,' }
    const { config } = await import('./config.js')
    expect(config.CORS_ORIGINS).toEqual(['https://urbantanker.com', 'https://www.urbantanker.com'])
  })

  it('defaults socket transports and validates configured transport lists', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'test', SOCKET_TRANSPORTS: undefined }
    const defaults = await import('./config.js')
    expect(defaults.config.SOCKET_TRANSPORTS).toEqual(['polling', 'websocket'])

    vi.resetModules()
    process.env.SOCKET_TRANSPORTS = ' polling '
    const pollingOnly = await import('./config.js')
    expect(pollingOnly.config.SOCKET_TRANSPORTS).toEqual(['polling'])

    vi.resetModules()
    process.env.SOCKET_TRANSPORTS = 'polling,websockets'
    await expect(import('./config.js')).rejects.toThrow('Invalid backend configuration')
  })

  it('treats blank values from .env.example as unset', async () => {
    process.env = { ...original, ...base, SUPABASE_SECRET_KEY: '', SUPABASE_DB_URL: '', ADMIN_REGISTRATION_KEY: '' }
    const { config } = await import('./config.js')
    expect(config.SUPABASE_DB_URL).toBeUndefined()
    expect(config.SUPABASE_SERVICE_ROLE_KEY).toBe('k')
  })

  it('drops a trailing slash from FRONTEND_ORIGIN so it matches the browser Origin header', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://urbantanker.in/' }
    const { config } = await import('./config.js')
    expect(config.FRONTEND_ORIGIN).toBe('https://urbantanker.in')
  })

  it('explains how to fix a missing required variable', async () => {
    process.env = { ...original, SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: 'k' }
    await expect(import('./config.js')).rejects.toThrow('Copy backend/.env.example to backend/.env')
  })

  it('requires NODE_ENV to be set explicitly', async () => {
    process.env = { ...original, ...base, NODE_ENV: '' }
    await expect(import('./config.js')).rejects.toThrow('NODE_ENV must be set to development, test, or production')
  })

  it('requires an independent signing secret before enabling admin role features', async () => {
    process.env = {
      ...original,
      ...base,
      NODE_ENV: 'test',
      FEATURE_FLAGS_JSON: '{"adminRoleSwitcher":true}',
      ROLE_FEATURE_TOKEN_SECRET: '',
    }
    await expect(import('./config.js')).rejects.toThrow('ROLE_FEATURE_TOKEN_SECRET (32+ characters) is required')

    vi.resetModules()
    process.env.ROLE_FEATURE_TOKEN_SECRET = 'r'.repeat(32)
    const { config } = await import('./config.js')
    expect(config.ROLE_FEATURE_TOKEN_SECRET).toBe('r'.repeat(32))
  })

  it('requires a TLS Redis URL in production', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.com', REDIS_URL: 'redis://cache.example.com:6379' }
    await expect(import('./config.js')).rejects.toThrow('rediss://')
  })

  it('requires https CORS origins in production', async () => {
    process.env = { ...original, ...base, NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.com', CORS_ORIGINS: 'http://urbantanker.com' }
    await expect(import('./config.js')).rejects.toThrow('CORS_ORIGINS entries must be https origins')
  })
})
