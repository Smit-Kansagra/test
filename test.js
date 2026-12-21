import test from 'node:test'
import { createServer } from 'node:http'
import { serveUploads } from './uploads.js'
import { syncUploads } from './sync.js'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createWebhook } from './webhook.js'
import { replyFor } from './bot.js'
import { saveInvoice } from './media.js'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createCanvas, PDFDocument } from '@napi-rs/canvas'
import { extractInvoice, queueExtraction } from './extraction.js'
import { openInvoices, storeInvoice, parseInvoice } from './invoices.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const text = body => ({ type: 'text', text: { body } })

test('private upload sync copies only completed invoices once', async t => {
  const remote = await mkdtemp(join(tmpdir(), 'sync-'))
  const local = join(remote, 'local')
  const token = 'a'.repeat(64)
  const name = 'b'.repeat(64) + '.jpg'
  const server = createServer((req, res) => serveUploads(req, res, req.url, token, remote))
  t.after(async () => {
    server.close()
    await rm(remote, { recursive: true, force: true })
  })
  await writeFile(join(remote, name), 'photo')
  await writeFile(join(remote, 'invoices.sqlite'), 'private')
  await writeFile(join(remote, 'unfinished.part'), 'partial')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  await assert.rejects(syncUploads(base, 'c'.repeat(64), local), /401/)
  const headers = { Authorization: 'Bearer ' + token }
  assert.equal((await fetch(base + '/uploads/invoices.sqlite', { headers })).status, 404)
  assert.equal(await syncUploads(base, token, local), 1)
  assert.equal(await syncUploads(base, token, local), 0)
  assert.deepEqual(await readdir(local), [name])
  assert.equal(await readFile(join(local, name), 'utf8'), 'photo')
})
const button = id => ({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id } } })

test('only hi starts or restarts a chat and bye cancels', () => {
  assert.equal(replyFor(text('hi there')), null)
  assert.equal(replyFor(button('sell')), null)
  assert.equal(replyFor(text(' Hi '), 'Sell').state, 'menu')
  assert.equal(replyFor(text('bye'), 'menu').state, null)
  assert.equal(replyFor(text('bye'), 'Purchase').state, null)
  assert.equal(replyFor(button('unknown'), 'menu').state, 'menu')
})

test('each choice prompts for an invoice and accepts photos', () => {
  for (const title of ['Purchase', 'Sell', 'Return']) {
    const reply = replyFor(button(title.toLowerCase()), 'menu')
    assert.equal(reply.state, title)
    assert.match(reply.message.text.body, /photo or PDF of your invoice/)
    assert.equal(replyFor(text(title), 'menu').state, title)
    const done = replyFor({ type: 'image', image: { id: 'photo' } }, reply.state)
    assert.equal(done.state, null)
    assert.ok(done.message.text.body.includes(title))
  }
})

test('webhook verifies challenges and signatures, isolates chats and ignores retries', async t => {
  const sent = []
  const saved = []
  const queued = []
  const server = createWebhook({
    META_APP_SECRET: 'test', WEBHOOK_VERIFY_TOKEN: 'verify', WHATSAPP_PHONE_NUMBER_ID: '123'
  }, (to, body) => sent.push({ to, body }), (_, attachment) => {
    saved.push(attachment.id)
    return 'invoice.pdf'
  }, (path, type) => queued.push([path, type]))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/webhook`
  const challenge = url + '?hub.mode=subscribe&hub.challenge=42&hub.verify_token='
  assert.equal(await (await fetch(challenge + 'verify')).text(), '42')
  assert.equal((await fetch(challenge + 'wrong')).status, 403)

  async function post(id, from, input, secret = 'test') {
    const value = {
      metadata: { phone_number_id: '123' },
      messages: [{ id, from, ...(typeof input === 'string' ? text(input) : input) }]
    }
    const body = JSON.stringify({ entry: [{ changes: [{ value }] }] })
    const signature = createHmac('sha256', secret).update(body).digest('hex')
    const response = await fetch(url, {
      method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=' + signature }
    })
    return response.status
  }
  assert.equal(await post('0', 'A', 'hi', 'wrong'), 403)
  assert.equal(await post('1', 'A', ' HI '), 200)
  await post('1', 'A', ' HI ')
  await post('2', 'B', button('sell'))
  await post('3', 'A', button('return'))
  await post('4', 'A', { type: 'document', document: { id: 'doc', mime_type: 'text/plain' } })
  await post('5', 'A', { type: 'document', document: { id: 'pdf', mime_type: 'application/pdf' } })
  await post('6', 'A', 'Sell')
  assert.deepEqual(sent.map(message => message.to), ['A', 'A', 'A', 'A'])
  const menu = sent[0].body.interactive
  assert.equal(menu.type, 'button')
  assert.equal(menu.body.text, 'Hello! How can I help you?')
  assert.deepEqual(menu.action.buttons, ['Purchase', 'Sell', 'Return'].map(title => ({
    type: 'reply', reply: { title, id: title.toLowerCase() }
  })))
  assert.match(sent[1].body.text.body, /Return selected/)
  assert.match(sent[2].body.text.body, /photo or PDF/)
  assert.match(sent[3].body.text.body, /received for Return/)
  assert.deepEqual(saved, ['pdf'])
  assert.deepEqual(queued, [['invoice.pdf', 'Return']])
})

test('downloads invoices, reuses paths on retry and removes incomplete files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'invoice-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = { GRAPH_API_VERSION: 'v24.0', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_ACCESS_TOKEN: 'test' }
  const bytes = Buffer.from([0, 255, 42])
  const url = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/test'
  for (const [mime_type, ext] of [['image/jpeg', 'jpg'], ['image/png', 'png'], ['application/pdf', 'pdf']]) {
    const download = size => saveInvoice(config, { id: '456', mime_type }, ext, directory, async (target, options) => {
      assert.equal(options.headers.Authorization, 'Bearer test')
      if (target.href === url) return new Response(bytes)
      assert.equal(target.href, 'https://graph.facebook.com/v24.0/456?phone_number_id=123')
      return Response.json({ url, mime_type, file_size: size })
    })
    await assert.rejects(download(4), /Incomplete/)
    await download(3)
    await download(3)
    const names = (await readdir(directory)).filter(name => name.endsWith('.' + ext))
    assert.equal(names.length, 1)
    assert.deepEqual(await readFile(join(directory, names[0])), bytes)
  }
  assert.equal((await readdir(directory)).length, 3)
})

test('stores invoice fields once per upload and keeps missing fields null', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const raw = "Supplier: A's Shop\nBill To:\nRavi\nInvoice Date: 21/12/2026\nSubtotal: 100\nGrand Total: ₹1,23,456.78"
  const path = join(directory, 'sample.jpg')
  storeInvoice(path, 'Purchase', raw)
  storeInvoice(path, 'Purchase', raw)
  assert.throws(() => storeInvoice(path, 'Other', raw), /CHECK/)
  const db = openInvoices(directory)
  try {
    const rows = db.prepare('SELECT * FROM invoices').all()
    assert.equal(rows.length, 1)
    assert.deepEqual({ ...rows[0] }, {
      source: 'sample.jpg', name: "A's Shop", amount: '123456.78',
      date: '2026-12-21', type: 'Purchase', extracted_text: raw
    })
  } finally {
    db.close()
  }
  assert.equal(parseInvoice(raw, 'Sell').name, 'Ravi')
  assert.deepEqual(parseInvoice('Date: 31/02/2026\nSubtotal: 5', 'Return'), {
    name: null, amount: null, date: null
  })
  assert.equal(parseInvoice('Amount: -12.5', 'Return').amount, '-12.50')
})

test('reads photos and mixed PDFs locally, leaving no partial output on failure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ocr-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const canvas = createCanvas(800, 180)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 800, 180)
  ctx.fillStyle = 'black'
  ctx.font = '60px sans-serif'
  ctx.fillText('TOTAL 4567', 70, 110)
  for (const type of ['jpeg', 'png']) {
    const path = join(directory, 'invoice.' + type)
    await writeFile(path, canvas.toBuffer('image/' + type))
    assert.equal(await extractInvoice(path), path + '.txt')
    assert.match(await readFile(path + '.txt', 'utf8'), /TOTAL 4567/)
  }
  const pdf = new PDFDocument()
  const page = pdf.beginPage(400, 90)
  page.font = '30px sans-serif'
  page.fillText('Invoice 123', 30, 60)
  pdf.endPage()
  pdf.beginPage(400, 90).drawImage(canvas, 0, 0, 400, 90)
  pdf.endPage()
  const path = join(directory, 'invoice.pdf')
  await writeFile(path, pdf.close())
  await queueExtraction(path, 'Sell')
  const raw = await readFile(path + '.txt', 'utf8')
  assert.match(raw, /Invoice 123\s*\f\s*TOTAL 4567/)
  const db = openInvoices(directory)
  try {
    const row = db.prepare('SELECT * FROM invoices').get()
    assert.equal(row.extracted_text, raw)
    assert.equal(row.amount, '4567.00')
    assert.equal(row.type, 'Sell')
  } finally {
    db.close()
  }

  const bad = join(directory, 'bad.pdf')
  await writeFile(bad, 'invalid')
  await assert.rejects(extractInvoice(bad))
  assert.equal((await readdir(directory)).some(name => name.endsWith('.part') || name === 'bad.pdf.txt'), false)
})
