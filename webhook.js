import { createServer } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { basename, join, parse } from 'node:path'
import { watch } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { replyFor, review, text } from './bot.js'
import { parseInvoice, storeInvoice } from './invoices.js'
import { queueExtraction, waitForInvoice } from './extraction.js'
import { serveUploads } from './uploads.js'

function validSignature(body, signature, secret) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
}

export function createWebhook(config, send, {
  directory = join(import.meta.dirname, 'received'), extract = queueExtraction, interval
} = {}) {
  const sessions = new Map()
  const processed = new Map()
  const pending = new Map()
  const ttl = 30 * 60_000

  async function serialize(from, action) {
    const task = (pending.get(from) ?? Promise.resolve()).catch(() => {}).then(action)
    pending.set(from, task)
    try {
      await task
    } finally {
      if (pending.get(from) === task) pending.delete(from)
    }
  }

  async function processFile(from, state) {
    const active = () => {
      const session = sessions.get(from)
      return session?.state === state && session.expiry > Date.now()
    }
    let reply
    try {
      const path = await waitForInvoice(directory, state.key, active, interval)
      if (!path || !active()) return
      state.processing = true
      sessions.get(from).expiry = Infinity
      console.info('Invoice stored in received:', basename(path), 'Queued for PaddleOCR.')
      const raw = await extract(path, active)
      if (raw) console.info('PaddleOCR completed successfully:', basename(path))
      if (!active()) return
      const fields = parseInvoice(raw, state.type)
      if (fields.name?.length > 300) fields.name = null
      if (fields.amount?.length > 22) fields.amount = null
      reply = review({ path, type: state.type, raw, ...fields })
    } catch (error) {
      console.error('Invoice extraction failed:', state.key, error.code ?? error.name)
      reply = text('Could not read this invoice. Nothing saved. Send hi to retry.')
    }
    await serialize(from, async () => {
      if (!active()) return
      for (const part of reply.parts ?? []) await send(from, text(part).message)
      await send(from, reply.message)
      if (reply.state) console.info('Meta accepted WhatsApp invoice review:', state.key)
      if (reply.state) sessions.set(from, { state: reply.state, expiry: Date.now() + ttl })
      else sessions.delete(from)
    })
  }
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
            await serialize(from, async () => {
              if (processed.has(id)) return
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
                  sessions.delete(from)
                }
                await send(from, reply.message)
                console.info('Meta accepted WhatsApp reply')
                if (reply.state) sessions.set(from, {
                  state: reply.state, expiry: reply.state.processing ? Infinity : Date.now() + ttl
                })
                else sessions.delete(from)
                if (reply.state?.phase === 'waiting' && reply.state !== session.state) {
                  console.info('Place invoice in received with filename', reply.state.key, 'and original extension')
                  processFile(from, reply.state).catch(() => {
                    if (sessions.get(from)?.state === reply.state) sessions.delete(from)
                    console.error('Failed to deliver invoice review')
                  })
                }
              } else console.info('No reply matched this message')
              processed.set(id, Date.now() + ttl)
            })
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
  // Report unmatched drops without guessing which chat owns the invoice.
  server.once('listening', () => {
    const warn = () => console.warn('Folder notifications unavailable. Matching invoices will still be checked.')
    try {
      const watcher = watch(directory, (event, name) => {
        if (event !== 'rename' || !name || !/\.(jpe?g|png|pdf)$/i.test(name)) return
        const key = parse(name).name
        for (const { state, expiry } of sessions.values()) {
          if (state.key === key && expiry > Date.now()) return
        }
        lstat(join(directory, name)).then(file => {
          if (file.isFile()) console.warn('File stored in received:', JSON.stringify(name),
            'No matching WhatsApp session. Use the reference printed by this server.')
        }).catch(error => { if (error.code !== 'ENOENT') warn() })
      })
      watcher.on('error', warn)
      server.once('close', () => watcher.close())
    } catch { warn() }
  })
  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [from, session] of sessions) if (session.expiry <= now) sessions.delete(from)
    for (const [id, expiry] of processed) if (expiry <= now) processed.delete(id)
  }, 60_000).unref()
  server.on('close', () => {
    sessions.clear()
    clearInterval(cleanup)
  })
  return server
}
