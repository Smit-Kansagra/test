import { readFile, stat, writeFile } from 'node:fs/promises'
import { createCanvas } from '@napi-rs/canvas'
import english from '@tesseract.js-data/eng'
import { createWorker } from 'tesseract.js'

let worker
async function recognize(bytes) {
  worker ??= await createWorker('eng', 1, {
    langPath: english.langPath, cacheMethod: 'none',
    errorHandler() {} // Handle rejected recognition jobs through the caller.
  })
  const { data } = await worker.recognize(bytes)
  return data.text.trim()
}

async function readPage(page) {
  const { items } = await page.getTextContent()
  const text = items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('').trim()
  if (text) return text

  const { width, height } = page.getViewport({ scale: 1 })
  const scale = Math.min(3, 4096 / Math.max(width, height), Math.sqrt(8_000_000 / (width * height)))
  const viewport = page.getViewport({ scale })
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
  return recognize(canvas.toBuffer('image/png'))
}

async function readPdf(bytes) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({ data: new Uint8Array(bytes), maxImageSize: 25_000_000, verbosity: 0 })
  try {
    const pdf = await task.promise
    if (pdf.numPages > 25) throw new Error('Too many pages')
    const pages = []
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i)
      pages.push(await readPage(page))
      page.cleanup()
    }
    return pages.join('\n\f\n')
  } finally {
    await task.destroy()
  }
}

const [input, output] = process.argv.slice(2)
try {
  if ((await stat(input)).size > 25 * 1024 * 1024) throw new Error('Invoice too large')
  const bytes = await readFile(input)
  const text = input.endsWith('.pdf') ? await readPdf(bytes) : await recognize(bytes)
  if (!text.trim()) throw new Error('No readable text')
  await writeFile(output, text + '\n', { flag: 'wx', mode: 0o600 })
} finally {
  await worker?.terminate()
}
