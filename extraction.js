import { execFile } from 'node:child_process'
import { readdir, lstat } from 'node:fs/promises'
import { basename, join, parse } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
let pending = Promise.resolve()

export async function waitForInvoice(directory, key, active, interval = 1500) {
  let previous
  while (active()) {
    const entries = await readdir(directory, { withFileTypes: true })
    const matches = entries.filter(entry => entry.isFile() && parse(entry.name).name.toLowerCase() === key
      && /\.(jpe?g|png|pdf)$/i.test(entry.name))
    if (matches.length > 1) throw new Error('Multiple files for this invoice')
    if (matches.length) {
      const path = join(directory, matches[0].name)
      const { size, mtimeMs } = await lstat(path)
      const version = JSON.stringify([path, size, mtimeMs])
      if (size && version === previous) return path
      previous = version
    } else previous = undefined
    await delay(interval, undefined, { ref: false })
  }
}

export async function extractInvoice(path, signal) {
  const file = await lstat(path)
  if (!file.isFile() || file.size > 25 * 1024 * 1024) throw new Error('Invalid invoice file or size')
  const { stdout } = await run(process.env.OCR_PYTHON || 'python',
    ['-B', join(import.meta.dirname, 'paddle_ocr.py'), path], {
      windowsHide: true, signal,
      env: { ...process.env, HF_HUB_OFFLINE: '1' }, maxBuffer: 4 * 1024 * 1024
    })
  const text = JSON.parse(stdout)
  if (!text.trim()) throw new Error('No readable text')
  return text
}

// Keep OCR off the webhook request and run only one model at a time.
export function queueExtraction(path, active, signal) {
  const job = pending.then(() => {
    if (!active()) return
    console.info('PaddleOCR started:', basename(path))
    return extractInvoice(path, signal)
  })
  pending = job.catch(() => {})
  return job
}
