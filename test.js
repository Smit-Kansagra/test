import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createWebhook } from './webhook.js'
import { replyFor } from './bot.js'
import { saveInvoice } from './media.js'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const text = body => ({ type: 'text', text: { body } })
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
  const server = createWebhook({
    META_APP_SECRET: 'test', WEBHOOK_VERIFY_TOKEN: 'verify', WHATSAPP_PHONE_NUMBER_ID: '123'
  }, (to, body) => sent.push({ to, body }), (_, attachment) => saved.push(attachment.id))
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
