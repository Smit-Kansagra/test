import { createWebhook } from './webhook.js'
import { pollRelay } from './relay.js'

try {
  process.loadEnvFile('.env')
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}

const config = process.env
const required = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'META_APP_SECRET',
  'WEBHOOK_VERIFY_TOKEN', 'GRAPH_API_VERSION']
const missing = required.filter(key => !config[key]?.trim())
if (missing.length) {
  console.error('Missing required environment variables:', missing.join(', '))
  process.exit(1)
}
if (!/^v\d+\.\d+$/.test(config.GRAPH_API_VERSION) || !/^\d+$/.test(config.WHATSAPP_PHONE_NUMBER_ID)) {
  throw new Error('Check GRAPH_API_VERSION and WHATSAPP_PHONE_NUMBER_ID')
}

async function send(to, message) {
  const url = `https://graph.facebook.com/${config.GRAPH_API_VERSION}/${config.WHATSAPP_PHONE_NUMBER_ID}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, ...message }),
    signal: AbortSignal.timeout(8000)
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const code = data?.error?.code
    console.error('Meta returned HTTP', response.status, 'Meta code', Number.isInteger(code) ? code : 'unknown')
    if (code === 131005) {
      throw Object.assign(new Error('Meta denied WhatsApp messaging access'), { metaCode: code })
    }
    throw new Error('Message delivery failed')
  }
}

const port = Number(config.PORT || 3000)
const server = createWebhook(config, send)
server.listen(port, () => {
  console.log(`Webhook listening on port ${port} at /webhook`)
  if (process.argv.includes('--pull') && config.WHATSAPP_RELAY !== '1') {
    const controller = new AbortController()
    server.once('close', () => controller.abort())
    pollRelay(config, server.address().port, controller.signal).catch(error => {
      console.error(error.message)
      server.close()
    })
  }
})
