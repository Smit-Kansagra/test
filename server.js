import { createWebhook } from './webhook.js'

const config = process.env
const required = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'META_APP_SECRET',
  'WEBHOOK_VERIFY_TOKEN', 'GRAPH_API_VERSION']
const missing = required.filter(key => !config[key]?.trim())
if (missing.length) {
  console.error('Fill in .env before starting. Missing', missing.join(', '))
  process.exit(1)
}
if (!/^v\d+\.\d+$/.test(config.GRAPH_API_VERSION) || !/^\d+$/.test(config.WHATSAPP_PHONE_NUMBER_ID)) {
  throw new Error('Check GRAPH_API_VERSION and WHATSAPP_PHONE_NUMBER_ID in .env')
}

async function send(to, body) {
  const url = `https://graph.facebook.com/${config.GRAPH_API_VERSION}/${config.WHATSAPP_PHONE_NUMBER_ID}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }),
    signal: AbortSignal.timeout(8000)
  })
  if (!response.ok) {
    console.error('Meta returned HTTP', response.status)
    throw new Error('Message delivery failed')
  }
}

const port = Number(config.PORT || 3000)
createWebhook(config, send).listen(port, () => console.log(`Webhook listening on port ${port} at /webhook`))
