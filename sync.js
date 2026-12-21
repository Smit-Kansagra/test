import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { link, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { directory, isUpload } from './uploads.js'

export async function syncUploads(base, token, folder = directory) {
  if (!/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Invalid UPLOAD_SYNC_TOKEN')
  async function get(name) {
    const response = await fetch(base + '/uploads/' + name, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(120_000)
    })
    if (!response.ok) throw new Error('Upload sync returned HTTP ' + response.status)
    return response
  }
  const names = await (await get('')).json()
  if (!Array.isArray(names) || !names.every(isUpload)) throw new Error('Invalid upload list')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const existing = new Set(await readdir(folder))
  let copied = 0
  for (const name of names) {
    if (existing.has(name)) continue
    const response = await get(name)
    const temp = join(folder, randomUUID() + '.part')
    try {
      const output = createWriteStream(temp, { flags: 'wx', mode: 0o600 })
      await pipeline(response.body, output)
      if (!output.bytesWritten || output.bytesWritten !== Number(response.headers.get('content-length'))) {
        throw new Error('Incomplete download')
      }
      await link(temp, join(folder, name))
      copied++
    } finally {
      await rm(temp, { force: true })
    }
  }
  return copied
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const watch = process.argv.includes('--watch')
  const base = new URL(process.env.UPLOAD_SYNC_URL)
  if (base.protocol !== 'https:') throw new Error('Use an HTTPS service URL')
  do {
    try {
      const count = await syncUploads(base.origin, process.env.UPLOAD_SYNC_TOKEN)
      console.log('New files saved in', directory, count)
    } catch (error) {
      console.error(error.message)
      if (!watch) process.exitCode = 1
    }
    if (watch) await sleep(60_000)
  } while (watch)
}
