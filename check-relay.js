import { readDelivery } from './relay.js'
import { validSignature } from './webhook.js'
import { replyFor } from './bot.js'

const config = process.env
try {
  const url = new URL(config.UPLOAD_SYNC_URL)
  if (url.protocol !== 'https:' || !/^[a-f0-9]{64}$/.test(config.UPLOAD_SYNC_TOKEN)) {
    throw new Error('Check UPLOAD_SYNC_URL and UPLOAD_SYNC_TOKEN in .env.sync.')
  }
  const event = await readDelivery(url.origin, config.UPLOAD_SYNC_TOKEN, AbortSignal.timeout(15000))
  if (!event) {
    console.log('Connected. Queue empty. Send hi with the local relay stopped, then repeat this check.')
  } else {
    if (!config.META_APP_SECRET || !validSignature(event.body, event.signature, config.META_APP_SECRET)) {
      throw new Error('Signature mismatch. Set META_APP_SECRET in .env to the same App Secret as Render. Do not use the numeric App ID.')
    }
    const values = JSON.parse(event.body).entry.flatMap(entry => entry.changes.map(change => change.value))
    const match = values.find(value => value.metadata?.phone_number_id === config.WHATSAPP_PHONE_NUMBER_ID)
    if (!match) throw new Error('Signature valid. Check WHATSAPP_PHONE_NUMBER_ID in .env.')
    console.log('Signature and phone number ID verified. No message sent or acknowledged.')
    const menu = match.messages?.map(message => replyFor(message, null)).find(reply => reply?.state === 'menu')
    if (menu) console.log('Menu preview:', menu.message.interactive.action.buttons.map(b => b.reply.title).join(', '))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
