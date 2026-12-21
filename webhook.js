import { createServer } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { basename, join } from 'node:path'
import { saveInvoice } from './media.js'
import { replyFor, review, text } from './bot.js'
import { openInvoices, parseInvoice, storeInvoice } from './invoices.js'
import { queueExtraction } from './extraction.js'
import { serveUploads } from './uploads.js'
import { createRelay } from './relay.js'

export function validSignature(body, signature, secret) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
}

export function createWebhook(config, send, {
  directory = join(import.meta.dirname, 'received'), extract = queueExtraction, download = saveInvoice
} = {}) {
  const sessions = new Map()
  const pending = new Map()
  const ttl = 30 * 60_000
  const db = openInvoices(directory)
  const relay = config.WHATSAPP_RELAY === '1' && createRelay(db, config.UPLOAD_SYNC_TOKEN)
  db.exec('CREATE TABLE IF NOT EXISTS processed_messages (id TEXT PRIMARY KEY, expiry INTEGER) STRICT')
  const seen = db.prepare('SELECT 1 FROM processed_messages WHERE id = ? AND expiry > ?')
  const remember = db.prepare('INSERT OR REPLACE INTO processed_messages VALUES (?, ?)')
  db.exec(`CREATE TABLE IF NOT EXISTS chat_sessions (
    sender TEXT PRIMARY KEY, state TEXT NOT NULL, expiry INTEGER
  ) STRICT`)
  const save = db.prepare('INSERT OR REPLACE INTO chat_sessions VALUES (?, ?, ?)')
  const remove = db.prepare('DELETE FROM chat_sessions WHERE sender = ?')

  function setSession(from, state) {
    const previous = sessions.get(from)
    if (previous && previous.state !== state) previous.controller.abort()
    if (!state) {
      remove.run(from)
      sessions.delete(from)
      return
    }
    const expiry = state.processing ? Infinity : Date.now() + ttl
    save.run(from, JSON.stringify(state), state.processing ? null : expiry)
    const controller = previous?.state === state ? previous.controller : new AbortController()
    sessions.set(from, { state, expiry, controller })
  }

  function startProcessing(from, state) {
    const { signal } = sessions.get(from).controller
    processFile(from, state, signal).catch(() => {
      if (signal.aborted) return
      setSession(from, null)
      console.error('Failed to deliver invoice review')
    })
  }

  async function serialize(from, action) {
    const task = (pending.get(from) ?? Promise.resolve()).catch(() => {}).then(action)
    pending.set(from, task)
    try {
      await task
    } finally {
      if (pending.get(from) === task) pending.delete(from)
    }
  }

  async function processFile(from, state, signal) {
    let reply
    try {
      if (!state.path) {
        const path = await download(config, state.attachment, state.messageId, directory)
        if (signal.aborted) return
        state.path = path
        delete state.attachment
        setSession(from, state)
      }
      const path = state.path
      console.info('Invoice stored in received:', basename(path), 'Queued for PaddleOCR.')
      const raw = await extract(path, signal)
      if (signal.aborted) return
      console.info('PaddleOCR completed successfully:', basename(path))
      const fields = parseInvoice(raw, state.type)
      if (fields.name?.length > 300) fields.name = null
      if (fields.amount?.length > 22) fields.amount = null
      reply = review({ path, type: state.type, raw, ...fields })
    } catch (error) {
      if (signal.aborted) return
      console.error(state.path ? 'Invoice extraction failed' : 'Invoice download failed', error.code ?? error.name)
      reply = text(state.path ? 'Could not read this invoice. Send hi to retry.'
        : 'Could not download this invoice. Please send the photo or PDF again.',
        state.path ? null : { phase: 'waiting', type: state.type })
    }
    await serialize(from, async () => {
      if (signal.aborted) return
      for (const part of reply.parts ?? []) await send(from, text(part).message)
      await send(from, reply.message)
      if (reply.state) console.info('Meta accepted WhatsApp invoice review:', basename(state.path))
      setSession(from, reply.state)
    })
  }
  const server = createServer(async (req, res) => {
    function finish(status, body = '') {
      res.writeHead(status, { 'Content-Type': 'text/plain' })
      res.end(body)
    }
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    if (relay && (pathname === '/relay' || pathname.startsWith('/relay/'))) {
      return relay.handle(req, res, pathname)
    }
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
      if (relay) {
        relay.enqueue(req.headers['x-hub-signature-256'], body)
        return finish(200)
      }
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
            await serialize(from, async () => {
              if (seen.get(id, Date.now())) return
              const session = sessions.get(from)
              const reply = replyFor(message, session?.expiry > Date.now() ? session.state : null)
              if (reply) {
                console.info('Preparing WhatsApp reply')
                if (reply.approved) {
                  const { path, type, raw } = reply.approved
                  if (!storeInvoice(path, type, raw, reply.approved)) {
                    reply.message = text('Invoice already saved.').message
                  }
                  // A failed WhatsApp confirmation cannot undo a committed approval.
                  setSession(from, null)
                }
                if (reply.state === 'menu' || (!reply.state && !reply.approved)) setSession(from, reply.state)
                await send(from, reply.message)
                console.info('Meta accepted WhatsApp reply')
                if (reply.state && reply.state !== 'menu') setSession(from, reply.state)
                if (reply.state?.processing && reply.state !== session?.state) {
                  startProcessing(from, reply.state)
                }
              } else console.info('No reply matched this message')
              remember.run(id, Date.now() + ttl)
            })
          }
        }
      }
      finish(200)
    } catch (error) {
      if (error instanceof SyntaxError) return finish(400)
      if (error.metaCode === 131005) {
        console.error('Meta denied WhatsApp messaging access (131005). Run npm run check:whatsapp.')
        res.setHeader('X-Meta-Error-Code', '131005')
        return finish(502)
      }
      console.error('Webhook processing failed. Check connectivity, Meta credentials and received folder permissions.')
      finish(502)
    }
  })
  server.once('listening', () => {
    if (relay) return
    for (const row of db.prepare('SELECT * FROM chat_sessions').all()) {
      const state = JSON.parse(row.state)
      if (row.expiry !== null && row.expiry <= Date.now()) {
        remove.run(row.sender)
        continue
      }
      sessions.set(row.sender, { state, expiry: row.expiry ?? Infinity, controller: new AbortController() })
      if (state.processing && (state.path || state.attachment)) startProcessing(row.sender, state)
      else if (state.processing) setSession(row.sender, { phase: 'waiting', type: state.type })
    }
  })
  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [from, session] of sessions) if (session.expiry <= now) setSession(from, null)
    db.prepare('DELETE FROM processed_messages WHERE expiry <= ?').run(now)
  }, 60_000).unref()
  server.on('close', () => {
    for (const { controller } of sessions.values()) controller.abort()
    sessions.clear()
    db.close()
    clearInterval(cleanup)
  })
  return server
}
