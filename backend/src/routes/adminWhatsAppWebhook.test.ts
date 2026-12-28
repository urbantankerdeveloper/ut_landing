import { createHmac } from 'node:crypto'
import express, { type Request } from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const databaseState = vi.hoisted(() => {
  process.env.WHATSAPP_APP_SECRET = 'meta-webhook-test-secret'
  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'meta-verify-test-token'
  return { queries: [] as Array<{ sql: string; params: unknown[] }> }
})

vi.mock('../database.js', () => ({
  databasePool: {
    connect: vi.fn(async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        databaseState.queries.push({ sql, params })
        return { rows: [] }
      },
      release: vi.fn(),
    })),
  },
}))

import adminWhatsAppWebhook from './adminWhatsAppWebhook.js'

function app() {
  const application = express()
  application.use(express.json({
    verify: (request, _response, buffer) => {
      const rawBodyRequest = request as Request & { rawBody?: Buffer }
      rawBodyRequest.rawBody = Buffer.from(buffer)
    },
  }))
  application.use('/', adminWhatsAppWebhook)
  return application
}

function signature(body: string) {
  return `sha256=${createHmac('sha256', 'meta-webhook-test-secret').update(body).digest('hex')}`
}

describe('WhatsApp delivery webhook', () => {
  beforeEach(() => {
    databaseState.queries.length = 0
  })

  it('authenticates Meta verification and signed status callbacks', async () => {
    const verification = await request(app())
      .get('/')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'meta-verify-test-token',
        'hub.challenge': 'challenge-123',
      })
    expect(verification.status).toBe(200)
    expect(verification.text).toBe('challenge-123')

    const body = JSON.stringify({
      entry: [{
        changes: [{
          value: {
            statuses: [
              { id: 'wamid-delivered', status: 'delivered' },
              { id: 'wamid-failed', status: 'failed', errors: [{ code: 131047 }] },
              { id: 'wamid-retry', status: 'failed', errors: [{ code: 130429 }] },
            ],
          },
        }],
      }],
    })
    const callback = await request(app())
      .post('/')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', signature(body))
      .send(body)

    expect(callback.status).toBe(200)
    const updates = databaseState.queries.filter((query) => query.sql.includes('update public.admin_notification_outbox'))
    expect(updates).toHaveLength(3)
    expect(updates[0]?.params.slice(0, 2)).toEqual(['wamid-delivered', 'delivered'])
    expect(updates[1]?.params).toEqual([
      'wamid-failed',
      'failed',
      'WhatsApp delivery failed (code 131047)',
      false,
    ])
    expect(updates[2]?.params).toEqual([
      'wamid-retry',
      'failed',
      'WhatsApp delivery failed (code 130429)',
      true,
    ])
    expect(updates[2]?.sql).toContain('next_attempt_at')
  })

  it('rejects unsigned or incorrectly signed callbacks without database writes', async () => {
    const body = JSON.stringify({ entry: [] })
    const response = await request(app())
      .post('/')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', signature(`${body} `))
      .send(body)

    expect(response.status).toBe(401)
    expect(databaseState.queries).toHaveLength(0)
  })
})
