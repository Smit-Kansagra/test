import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
let pending = Promise.resolve()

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
export function queueExtraction(path, signal) {
  const job = pending.then(() => {
    if (signal.aborted) return
    console.info('PaddleOCR started:', basename(path))
    return extractInvoice(path, signal)
  })
  pending = job.catch(() => {})
  return job
}
