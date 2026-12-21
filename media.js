import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

const extensions = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['application/pdf', 'pdf']
])

export async function saveInvoice(config, attachment, messageId, directory = join(import.meta.dirname, 'received'), request = fetch) {
  const options = {
    headers: { Authorization: `Bearer ${config.WHATSAPP_ACCESS_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(60_000)
  }
  const endpoint = new URL(`https://graph.facebook.com/${config.GRAPH_API_VERSION}/${encodeURIComponent(attachment.id)}`)
  endpoint.searchParams.set('phone_number_id', config.WHATSAPP_PHONE_NUMBER_ID)
  const metadata = await request(endpoint, options)
  if (!metadata.ok) throw new Error('Media lookup failed')
  const media = await metadata.json()
  const extension = extensions.get(media.mime_type)
  if (!extension || (attachment.mime_type && attachment.mime_type !== media.mime_type)) {
    throw new Error('Unexpected invoice format')
  }
  const url = new URL(media.url)
  if (url.origin !== 'https://lookaside.fbsbx.com') throw new Error('Unexpected media origin')
  const response = await request(url, options)
  if (!response.ok || !response.body) throw new Error('Media download failed')

  // Retries use the same filename even if the acknowledgement failed.
  const key = createHash('sha256').update(messageId).digest('hex')
  const destination = join(directory, `${key}.${extension}`)
  const temporary = join(directory, `${randomUUID()}.part`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  try {
    const output = createWriteStream(temporary, { flags: 'wx', mode: 0o600 })
    await pipeline(response.body, output)
    if (!output.bytesWritten || (media.file_size != null && output.bytesWritten !== Number(media.file_size))) {
      throw new Error('Incomplete invoice download')
    }
    await rename(temporary, destination)
    return destination
  } finally {
    await rm(temporary, { force: true })
  }
}
