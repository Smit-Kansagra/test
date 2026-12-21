import { createServer } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { replyFor } from './bot.js'
import { saveInvoice } from './media.js'
import { queueExtraction } from './extraction.js'
import { serveUploads } from './uploads.js'

function validSignature(body, signature, secret) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
}

export function createWebhook(config, send, save = saveInvoice, extract = queueExtraction) {
  const sessions = new Map()
  const processed = new Map()
  const pending = new Map()
  const ttl = 30 * 60_000
  const server = createServer(async (req, res) => {
    function finish(status, body = '') {
      res.writeHead(status, { 'Content-Type': 'text/plain' })
      res.end(body)
    }
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
      return serveUploads(req, res, pathname, config.UPLOAD_SYNC_TOKEN)
    }
    if (pathname !== '/webhook') return finish(404)
    if (req.method === 'GET') {
      const verified = searchParams.get('hub.mode') === 'subscribe'
        && searchParams.get('hub.verify_token') === config.WEBHOOK_VERIFY_TOKEN
        && searchParams.has('hub.challenge')
      return verified ? finish(200, searchParams.get('hub.challenge')) : finish(403)
    }
    if (req.method !== 'POST') return finish(405)

    console.info('Webhook POST received')
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024 * 1024) return finish(413)
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks)
      if (!validSignature(body, req.headers['x-hub-signature-256'], config.META_APP_SECRET)) {
        console.warn('Invalid webhook signature. Check META_APP_SECRET.')
        return finish(403)
      }
      const payload = JSON.parse(body.toString())
      for (const entry of payload.entry ?? []) {
        for (const { value } of entry.changes ?? []) {
          if (value?.metadata?.phone_number_id !== config.WHATSAPP_PHONE_NUMBER_ID) {
            console.warn('Webhook skipped. Check WHATSAPP_PHONE_NUMBER_ID.')
            continue
          }
          for (const status of value.statuses ?? []) {
            if (status.status === 'failed') {
              const code = status.errors?.[0]?.code
              console.error('WhatsApp delivery failed. Meta code', Number.isInteger(code) ? code : 'unknown')
            } else if (['sent', 'delivered', 'read'].includes(status.status)) {
              console.info('WhatsApp message', status.status)
            }
          }
          for (const message of value.messages ?? []) {
            const { id, from } = message
            if (!id || !from) continue
            // Serialize deliveries for each sender, including concurrent retries.
            const task = (pending.get(from) ?? Promise.resolve()).then(async () => {
              if (processed.has(id)) return
              const session = sessions.get(from)
              const reply = replyFor(message, session?.expiry > Date.now() ? session.state : null)
              if (reply) {
                console.info('Preparing WhatsApp reply')
                if (reply.attachment) {
                  const path = await save(config, reply.attachment, id)
                  extract(path, session.state)
                }
                await send(from, reply.message)
                console.info('Meta accepted WhatsApp reply')
                if (reply.state) sessions.set(from, { state: reply.state, expiry: Date.now() + ttl })
                else sessions.delete(from)
              } else console.info('No reply matched this message')
              processed.set(id, Date.now() + ttl)
            })
            pending.set(from, task)
            try {
              await task
            } finally {
              if (pending.get(from) === task) pending.delete(from)
            }
          }
        }
      }
      finish(200)
    } catch (error) {
      if (error instanceof SyntaxError) return finish(400)
      console.error('Webhook processing failed. Check connectivity, Meta credentials and received folder permissions.')
      finish(502)
    }
  })
  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [from, session] of sessions) if (session.expiry <= now) sessions.delete(from)
    for (const [id, expiry] of processed) if (expiry <= now) processed.delete(id)
  }, 60_000).unref()
  server.on('close', () => clearInterval(cleanup))
  return server
}
