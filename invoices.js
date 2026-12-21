import { mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openInvoices(directory = join(import.meta.dirname, 'received')) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'invoices.sqlite'))
  db.exec(
    "CREATE TABLE IF NOT EXISTS invoices (" +
    "source TEXT PRIMARY KEY, name TEXT, amount TEXT, date TEXT, " +
    "type TEXT NOT NULL CHECK(type IN ('Sell','Purchase','Return')), " +
    "extracted_text TEXT NOT NULL) STRICT"
  )
  return db
}

function invoiceDate(value) {
  const match = value?.match(/^(\d{4}|\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{1,2})\b/)
  if (!match) return null
  const [, first, month, last] = match
  const [year, day] = first.length === 4 ? [first, last] : [last, first]
  const iso = [year.length === 2 ? '20' + year : year, month.padStart(2, '0'), day.padStart(2, '0')].join('-')
  const date = new Date(iso)
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(iso) ? iso : null
}

export function parseInvoice(text, type) {
  const lines = text.split(/[\r\n\f]+/).map(line => line.trim()).filter(Boolean)
  function field(pattern) {
    for (const [i, line] of lines.entries()) {
      const label = line.match(pattern)
      if (!label) continue
      const value = line.slice(label[0].length).replace(/^[\s:#]+/, '').replace(/^-\s+/, '')
      if (value) return value
      if (lines[i + 1] && !lines[i + 1].includes(':')) return lines[i + 1]
    }
  }
  const supplier = /^(?:supplier|vendor|seller|sold by|from)(?: name)?\b/i
  const customer = /^(?:customer|buyer|bill(?:ed)? to|sold to|party)(?: name)?\b/i
  const name = field(type === 'Purchase' ? supplier : customer) ?? field(/^name\b/i)
  const total = field(/^(?:grand total|invoice total|total amount|net amount|net total)\b/i)
    ?? field(/^total(?=$|\s*[:₹$€£\d-]|\s+(?:INR|Rs\.?|\d))/i)
    ?? field(/^amount(?: due| payable)?\b/i)
  const number = total?.match(/^(?:(?:INR|Rs\.?|₹|\$|€|£)\s*)?(-?(?:\d{1,3}(?:,\d{2,3})*,\d{3}|\d+))(?:\.(\d{1,2}))?(?=$|\s|\/-)/i)
  const amount = number ? number[1].replaceAll(',', '') + '.' + (number[2] ?? '').padEnd(2, '0') : null
  const date = invoiceDate(field(/^(?:invoice|bill|transaction) date\b/i) ?? field(/^date\b/i))
  return { name: name ?? null, amount, date }
}

export function storeInvoice(path, type, text, fields = parseInvoice(text, type)) {
  const { name, amount, date } = fields
  const db = openInvoices(dirname(path))
  try {
    return db.prepare(
      'INSERT INTO invoices (source, name, amount, date, type, extracted_text) ' +
      'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source) DO NOTHING'
    ).run(basename(path), name, amount, date, type, text).changes
  } finally {
    db.close()
  }
}
