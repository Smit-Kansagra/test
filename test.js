import test from 'node:test'
import { createServer } from 'node:http'
import { serveUploads } from './uploads.js'
import { syncUploads } from './sync.js'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { createWebhook } from './webhook.js'
import { relayOnce } from './relay.js'
import { replyFor } from './bot.js'
import { saveInvoice } from './media.js'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createCanvas, PDFDocument } from '@napi-rs/canvas'
import { extractInvoice } from './extraction.js'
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
    assert.equal(reply.state.type, title)
    assert.match(reply.message.text.body, /photo or PDF of your invoice/)
    assert.equal(replyFor(text(title), 'menu').state.type, title)
    const done = replyFor({ type: 'image', image: { id: 'photo' } }, reply.state)
    assert.equal(done.state.attachment.id, 'photo')
    assert.ok(done.message.text.body.includes(title))
    assert.match(done.message.text.body, /processing your bill/)
  }
})

test('webhook verifies challenges and signatures, isolates chats and ignores retries', async t => {
  const sent = []
  const directory = await mkdtemp(join(tmpdir(), 'review-'))
  const db = openInvoices(directory)
  const rows = () => db.prepare('SELECT * FROM invoices').all()
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    db.close()
    await rm(directory, { recursive: true, force: true })
  })
  const queued = []
  const server = createWebhook({
    META_APP_SECRET: 'test', WEBHOOK_VERIFY_TOKEN: 'verify', WHATSAPP_PHONE_NUMBER_ID: '123'
  }, (to, body) => sent.push({ to, body }), {
    directory,
    download(config, attachment, id, folder) {
      const raw = 'Customer: Ana\nTotal: 45.00\nDate: 21/12/2026' + (id === 'long' ? '\n' + 'item '.repeat(1100) : '')
      return saveInvoice({ ...config, GRAPH_API_VERSION: 'v24.0' }, attachment, id, folder,
        async url => url.hostname === 'graph.facebook.com'
          ? Response.json({ url: 'https://lookaside.fbsbx.com/test', mime_type: attachment.mime_type })
          : new Response(raw))
    },
    async extract(path) {
      queued.push(path)
      return readFile(path, 'utf8')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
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
  assert.deepEqual(sent.map(message => message.to), ['A', 'A', 'A'])
  const menu = sent[0].body.interactive
  assert.equal(menu.type, 'button')
  assert.equal(menu.body.text, 'Hello! How can I help you?')
  assert.deepEqual(menu.action.buttons, ['Purchase', 'Sell', 'Return'].map(title => ({
    type: 'reply', reply: { title, id: title.toLowerCase() }
  })))
  assert.match(sent[1].body.text.body, /Return selected/)
  assert.match(sent[2].body.text.body, /photo or PDF/)
  assert.deepEqual(queued, [])
  async function upload(extra = '') {
    const count = sent.length + 1
    if (extra) await post('long', 'A', { type: 'image', image: { id: 'photo', mime_type: 'image/jpeg' } })
    else {
      await post('5', 'A', { type: 'document', document: { id: 'pdf', mime_type: 'application/pdf' } })
      await post('5', 'A', { type: 'document', document: { id: 'pdf', mime_type: 'application/pdf' } })
    }
    assert.match(sent[count - 1].body.text.body, /processing your bill/)
    const raw = 'Customer: Ana\nTotal: 45.00\nDate: 21/12/2026' + extra
    for (let i = 0; i < 100 && !sent.at(-1).body.interactive; i++) await delay(10)
    if (extra) {
      const parts = sent.slice(count, -1)
      assert.ok(parts.every(p => p.to === 'A' && p.body.text.body.length <= 4096))
      assert.equal(parts.map(p => p.body.text.body).join(''), 'PaddleOCR output\n' + raw)
    }
    assert.equal(queued.length, extra ? 2 : 1)
    assert.match(queued.at(-1), extra ? /[a-f0-9]{64}\.jpg$/ : /[a-f0-9]{64}\.pdf$/)
    assert.equal(await readFile(queued.at(-1), 'utf8'), raw)
    assert.equal(sent.at(-1).to, 'A')
    return sent.at(-1).body.interactive
  }
  const first = await upload()
  assert.match(first.body.text, /Type: Return\nName: Ana\nAmount: 45.00\nDate: 2026-12-21/)
  assert.match(first.body.text, /PaddleOCR output\nCustomer: Ana/)
  assert.deepEqual(first.action.buttons.map(b => b.reply.title), ['Changes', 'Approve', 'Not approve'])
  const approve = button(first.action.buttons[1].reply.id)
  assert.equal(rows().length, 0)
  await post('7', 'B', approve)
  await post('8', 'A', button(first.action.buttons[2].reply.id))
  assert.match(sent.at(-1).body.text.body, /discarded/)
  await post('9', 'A', approve)
  assert.equal(rows().length, 0)
  await post('10', 'A', 'hi')
  await post('11', 'A', 'Sell')
  const second = await upload('\n' + 'item '.repeat(1100))
  await post('change', 'A', button(second.action.buttons[0].reply.id))
  assert.match(sent.at(-1).body.text.body, /one per line/)
  await post('12', 'A', 'Name: Ravi\nAmount: 55.5\nDate: 2026-12-20')
  const edited = sent.at(-1).body.interactive
  assert.match(edited.body.text, /Name: Ravi\nAmount: 55.50\nDate: 2026-12-20/)
  await post('13', 'A', button(second.action.buttons[1].reply.id))
  assert.equal(rows().length, 0)
  const save = button(edited.action.buttons[1].reply.id)
  await Promise.all([post('14', 'A', save), post('14', 'A', save)])
  await post('15', 'A', save)
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].name, 'Ravi')
  assert.equal(rows()[0].amount, '55.50')
  assert.equal(rows()[0].date, '2026-12-20')
  assert.equal(rows()[0].type, 'Sell')
  assert.match(rows()[0].extracted_text, /Ana/)
})

test('relay preserves chats across restarts and hi cancels only the previous sender job', async t => {
  const root = await mkdtemp(join(tmpdir(), 'relay-'))
  const directory = join(root, 'pc')
  const token = 'a'.repeat(64)
  const config = { META_APP_SECRET: 'test', WHATSAPP_PHONE_NUMBER_ID: '123' }
  const sent = []
  const servers = []
  const close = server => new Promise(resolve => server.close(resolve))
  t.after(async () => {
    for (const server of servers) if (server.listening) await close(server)
    await rm(root, { recursive: true, force: true })
  })
  async function listen(server) {
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }
  const origin = await listen(createWebhook({ ...config, WHATSAPP_RELAY: '1', UPLOAD_SYNC_TOKEN: token },
    () => assert.fail('Relay cannot reply'), { directory: join(root, 'remote') }))
  let started
  const pc = () => createWebhook(config, (to, message) => sent.push({ to, message }), {
    directory,
    async download(config, attachment, id, folder) {
      const path = join(folder, id + '.jpg')
      await writeFile(path, attachment.id)
      return path
    },
    async extract(path, signal) {
      const raw = await readFile(path, 'utf8')
      if (raw === 'cancel') {
        started = signal
        await once(signal, 'abort')
      }
      return raw
    }
  })
  let local = await listen(pc())
  const pull = () => relayOnce(origin, token, local)
  async function post(id, from, body, checkMismatch = false) {
    const value = { metadata: { phone_number_id: '123' }, messages: [{ id, from, ...(typeof body === 'string' ? text(body) : body) }] }
    const data = JSON.stringify({ entry: [{ changes: [{ value }] }] })
    const signature = createHmac('sha256', 'test').update(data).digest('hex')
    const response = await fetch(origin + '/webhook', {
      method: 'POST', body: data, headers: { 'x-hub-signature-256': 'sha256=' + signature }
    })
    assert.equal(response.status, 200)
    if (checkMismatch) {
      const wrong = createWebhook({ ...config, META_APP_SECRET: 'wrong' },
        () => assert.fail('Unverified message must not trigger a reply'), { directory: join(root, 'wrong') })
      const wrongUrl = await listen(wrong)
      await assert.rejects(relayOnce(origin, token, wrongUrl), /Local signature rejected/)
      await close(wrong)
      servers.pop()
      const blocked = createWebhook(config, () => {
        throw Object.assign(new Error('Denied'), { metaCode: 131005 })
      }, { directory: join(root, 'blocked') })
      const blockedUrl = await listen(blocked)
      await assert.rejects(relayOnce(origin, token, blockedUrl), { metaCode: 131005 })
      await close(blocked)
      servers.pop()
    }
    assert.equal(await pull(), true)
  }
  const photo = id => ({ type: 'image', image: { id } })
  assert.equal((await fetch(origin + '/relay')).status, 401)
  await post('1', 'A', 'hi', true)
  assert.deepEqual(sent[0].message.interactive.action.buttons.map(b => b.reply.title), ['Purchase', 'Sell', 'Return'])
  await post('2', 'A', 'Purchase')
  await post('3', 'B', 'hi')
  await post('4', 'B', 'Sell')
  await close(servers.at(-1))
  local = await listen(pc())
  await post('1', 'A', 'hi')
  assert.equal(sent.length, 4)
  await post('cancel', 'A', photo('cancel'))
  for (let i = 0; i < 100 && !started; i++) await delay(10)
  await post('5', 'A', 'hi')
  assert.equal(started.aborted, true)
  await post('6', 'A', 'Return')
  await post('a-photo', 'A', photo('Customer: Ravi'))
  await post('b-photo', 'B', photo('Customer: Ana'))
  for (let i = 0; i < 100 && sent.length < 11; i++) await delay(10)
  assert.equal(sent.length, 11)
  const reviews = new Map(sent.filter(entry => entry.message.interactive?.body.text.includes('PaddleOCR'))
    .map(({ to, message }) => [to, message.interactive.body.text]))
  assert.match(reviews.get('A'), /Type: Return\nName: Ravi/)
  assert.match(reviews.get('B'), /Type: Sell\nName: Ana/)
  assert.equal(await pull(), false)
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

test('PaddleOCR reads photos and mixed PDFs without storing drafts', { skip: !process.env.TEST_OCR }, async t => {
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
    assert.match(await extractInvoice(path), /TOTAL\s*4567/i)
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
  const raw = await extractInvoice(path)
  assert.match(raw, /Invoice\s*123\s*\f\s*TOTAL\s*4567/i)
  assert.deepEqual((await readdir(directory)).sort(), ['invoice.jpeg', 'invoice.pdf', 'invoice.png'])
})
