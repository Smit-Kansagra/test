import { timingSafeEqual } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

// Render keeps signed deliveries until the PC acknowledges them.
export function createRelay(db, token) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Set UPLOAD_SYNC_TOKEN on the relay')
  db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, signature TEXT UNIQUE, body TEXT, expires INTEGER
  ) STRICT`)
  const prune = db.prepare('DELETE FROM deliveries WHERE expires <= ?')
  return {
    enqueue(signature, body) {
      prune.run(Date.now())
      db.prepare('INSERT OR IGNORE INTO deliveries(signature, body, expires) VALUES (?, ?, ?)')
        .run(signature, body.toString(), Date.now() + 30 * 60_000)
    },
    handle(req, res, pathname) {
      res.setHeader('Cache-Control', 'private, no-store')
      const auth = Buffer.from(req.headers.authorization ?? '')
      const expected = Buffer.from('Bearer ' + token)
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
        return res.writeHead(401).end()
      }
      prune.run(Date.now())
      if (req.method === 'GET' && pathname === '/relay') {
        const row = db.prepare('SELECT id, signature, body FROM deliveries ORDER BY id LIMIT 1').get()
        if (!row) return res.writeHead(204).end()
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(row))
      }
      if (req.method === 'DELETE' && /^\/relay\/\d+$/.test(pathname)) {
        db.prepare('DELETE FROM deliveries WHERE id = ?').run(Number(pathname.slice(7)))
        return res.writeHead(204).end()
      }
      res.writeHead(404).end()
    }
  }
}

export async function readDelivery(origin, token, signal) {
  const options = { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal }
  const response = await fetch(origin + '/relay', options)
  if (response.status === 204) return null
  if (!response.ok) throw new Error('Relay HTTP ' + response.status)
  const { id, signature, body } = await response.json()
  if (!Number.isSafeInteger(id)) throw new Error('Invalid relay delivery')
  return { id, signature, body }
}

export async function relayOnce(origin, token, local, signal) {
  const delivery = await readDelivery(origin, token, signal)
  if (!delivery) return false
  const { id, signature, body } = delivery
  // Local webhook verifies the original Meta signature before touching any session.
  const result = await fetch(local + '/webhook', {
    method: 'POST', headers: { 'x-hub-signature-256': signature }, body, redirect: 'error', signal
  })
  if (result.status === 403) {
    throw new Error('Local signature rejected. Copy META_APP_SECRET from Render into .env, then restart npm run start:relay. Event remains queued.')
  }
  if (result.headers.get('x-meta-error-code') === '131005') {
    throw Object.assign(new Error('Meta denied sending (131005). Relay stopped without acknowledging the event. Run npm run check:whatsapp, resolve the account issue and restart npm run start:relay.'), { metaCode: 131005 })
  }
  if (!result.ok) throw new Error('Local webhook HTTP ' + result.status)
  const ack = await fetch(origin + '/relay/' + id, {
    headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal, method: 'DELETE'
  })
  if (!ack.ok) throw new Error('Relay acknowledgement HTTP ' + ack.status)
  return true
}

export async function pollRelay(config, port, signal) {
  const url = new URL(config.UPLOAD_SYNC_URL)
  if (url.protocol !== 'https:' || !/^[a-f0-9]{64}$/.test(config.UPLOAD_SYNC_TOKEN)) {
    throw new Error('Check HTTPS URL and token in .env.sync')
  }
  console.info('Reading WhatsApp events from', url.host)
  while (!signal.aborted) {
    try {
      if (await relayOnce(url.origin, config.UPLOAD_SYNC_TOKEN, 'http://127.0.0.1:' + port, signal)) continue
    } catch (error) {
      if (signal.aborted) return
      if (error.metaCode === 131005) throw error
      console.error('WhatsApp relay unavailable:', error.message)
      await delay(8000)
    }
    await delay(2000)
  }
}
