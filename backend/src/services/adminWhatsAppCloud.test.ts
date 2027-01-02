import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

const testSecret = 'meta-webhook-test-secret'

vi.hoisted(() => {
  process.env.WHATSAPP_APP_SECRET = 'meta-webhook-test-secret'
  process.env.WHATSAPP_ACCESS_TOKEN = 'test-access-token'
  process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890'
})

import { sendAdminWhatsAppTemplate, verifyMetaWebhookSignature } from './adminWhatsAppCloud.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Meta WhatsApp Cloud API', () => {
  it('verifies webhook signatures against the exact raw request body', () => {
    const rawBody = Buffer.from('{"entry":[]}', 'utf8')
    const digest = createHmac('sha256', testSecret).update(rawBody).digest('hex')

    expect(verifyMetaWebhookSignature(rawBody, `sha256=${digest}`)).toBe(true)
    expect(verifyMetaWebhookSignature(Buffer.from('{"entry":[{}]}'), `sha256=${digest}`)).toBe(false)
    expect(verifyMetaWebhookSignature(rawBody, 'sha256=not-a-signature')).toBe(false)
  })

  it('retries Meta rate-limit errors but does not retry invalid templates', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 4 } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 132000 } }), { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)

    const temporary = await sendAdminWhatsAppTemplate(
      'booking.confirmed',
      '+918220015521',
      ['UT-100'],
      '20000000-0000-4000-8000-000000000001',
    )
    const permanent = await sendAdminWhatsAppTemplate(
      'booking.confirmed',
      '+918220015521',
      ['UT-100'],
      '20000000-0000-4000-8000-000000000001',
    )

    expect(temporary).toMatchObject({ queued: false, permanent: false })
    expect(permanent).toMatchObject({ queued: false, permanent: true })
  })
})
