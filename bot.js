import { randomBytes } from 'node:crypto'
import { parseInvoice } from './invoices.js'

const choices = ['Purchase', 'Sell', 'Return']
const token = () => randomBytes(8).toString('hex')

function buttons(state, body, titles, suffix = '') {
  return {
    state,
    message: {
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body },
        action: {
          buttons: titles.map(title => ({
            type: 'reply', reply: { id: title.toLowerCase() + suffix, title }
          }))
        }
      }
    }
  }
}

export function text(body, state = null) {
  return { state, message: { type: 'text', text: { body } } }
}

export function review(draft) {
  const { type, name, amount, date } = draft
  const version = token()
  const summary = [
    'Check your invoice',
    'Type: ' + type,
    'Name: ' + (name ?? 'Unknown'),
    'Amount: ' + (amount ?? 'Unknown'),
    'Date: ' + (date ?? 'Unknown'),
    '',
    'Tap Changes to edit the fields.',
    'Approve saves the displayed values. Unknown fields stay blank.'
  ].join('\n')
  const output = 'PaddleOCR output\n' + draft.raw.replaceAll('\f', '\n')
  const inline = !draft.version && output.length + summary.length + 2 <= 1024
  const reply = buttons({ ...draft, phase: 'review', version },
    inline ? output + '\n\n' + summary : summary,
    ['Changes', 'Approve', 'Not approve'], ':' + version)
  if (!inline && !draft.version) {
    // Keep long OCR output separate from the interactive message.
    reply.parts = output.match(/[\s\S]{1,2000}/gu)
  }
  return reply
}

function edit(state, body) {
  const draft = { ...state }
  const invalid = () => text('No changes made. Send Name: Ravi, Amount: 120.50 or Date: YYYY-MM-DD, one per line.', state)
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^(name|amount|date):\s*(.+)$/i)
    if (!match) return invalid()
    const field = match[1].toLowerCase()
    const value = match[2].trim()
    if (field === 'name' && value && value.length <= 300) draft.name = value
    else if (field === 'amount' && /^-?\d{1,18}(\.\d{1,2})?$/.test(value)) {
      draft.amount = parseInvoice('Amount: ' + value, state.type).amount
    } else if (field === 'date' && /^\d{4}-\d\d-\d\d$/.test(value)
      && parseInvoice('Date: ' + value, state.type).date === value) draft.date = value
    else return invalid()
  }
  return review(draft)
}

export function replyFor(message, state) {
  const { type, interactive } = message
  const body = type === 'text' && typeof message.text?.body === 'string' ? message.text.body.trim() : ''
  const input = body.toLowerCase()
  if (input === 'hi') return buttons('menu', 'Hello! How can I help you?', choices)
  if (!state) return null
  if (input === 'bye') return text('Goodbye!')
  const button = type === 'interactive' && interactive?.type === 'button_reply'
  const id = button ? interactive.button_reply?.id : input
  if (state.phase === 'review') {
    if (button && id === 'changes:' + state.version) {
      return text('Send only the fields you want to change, one per line. Example:\nName: Ravi\nAmount: 120.50\nDate: 2026-12-21', state)
    }
    if (button && id === 'approve:' + state.version) {
      return { ...text('Invoice saved. Send hi to start again.'), approved: state }
    }
    if (button && id === 'not approve:' + state.version) {
      return text('Invoice discarded. Nothing saved. Send hi to start again.')
    }
    return body ? edit(state, body) : text('Use the buttons on your latest review.', state)
  }
  if (state.phase === 'waiting') {
    if (state.processing) return text('Your invoice is downloading or being read by PaddleOCR.', state)
    const photo = type === 'image' && message.image?.id
    const pdf = type === 'document' && message.document?.id && message.document.mime_type === 'application/pdf'
    if (photo || pdf) {
      const { id, mime_type } = message[type]
      return text(`Bill received for ${state.type}. We're processing your bill.`, {
        phase: 'waiting', type: state.type, processing: true,
        attachment: { id, mime_type }, messageId: message.id
      })
    }
    return text('Please send your invoice as a photo or PDF.', state)
  }
  const choice = choices.find(title => title.toLowerCase() === id)
  if (!choice) return buttons('menu', 'Please choose Purchase, Sell, or Return.', choices)
  return text(`${choice} selected. Please upload a photo or PDF of your invoice.`,
    { phase: 'waiting', type: choice })
}
