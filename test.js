import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createWebhook } from './webhook.js'
import { replyFor } from './bot.js'

test('only hi starts a chat and bye ends it', () => {
  assert.equal(replyFor('hi there', false), null)
  assert.equal(replyFor(' Hi ', false).active, true)
  assert.equal(replyFor('bye', true).active, false)
})

test('webhook verifies challenges and signatures, isolates chats and ignores retries', async t => {
  const sent = []
  const server = createWebhook({
    META_APP_SECRET: 'test', WEBHOOK_VERIFY_TOKEN: 'verify', WHATSAPP_PHONE_NUMBER_ID: '123'
  }, (to, body) => sent.push({ to, body }))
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
      messages: [{ id, from, type: 'text', text: { body: input } }]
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
  await post('2', 'B', 'Sam')
  await post('3', 'A', 'Alex')
  await post('4', 'A', 'Sam')
  assert.deepEqual(sent.map(message => message.to), ['A', 'A'])
  assert.match(sent[0].body, /name/)
  assert.match(sent[1].body, /Alex/)
})
