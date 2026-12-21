import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm } from 'node:fs/promises'
import { storeInvoice } from './invoices.js'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const script = fileURLToPath(new URL('./ocr.js', import.meta.url))
let pending = Promise.resolve()

export async function extractInvoice(path) {
  const output = path + '.txt'
  const temporary = output + '.' + randomUUID() + '.part'
  try {
    await run(process.execPath, ['--max-old-space-size=256', script, path, temporary], {
      windowsHide: true, timeout: 120_000, killSignal: 'SIGKILL'
    })
    await rename(temporary, output)
    return output
  } finally {
    await rm(temporary, { force: true })
  }
}

// Keep OCR off the webhook request and run only one model at a time.
export function queueExtraction(path, type) {
  pending = pending.then(async () => {
    const output = await extractInvoice(path)
    storeInvoice(path, type, await readFile(output, 'utf8'))
  }).catch(error => {
    console.error('Invoice extraction or storage failed. Original retained:', path, error.code)
  })
  return pending
}
