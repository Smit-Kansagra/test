const choices = ['Purchase', 'Sell', 'Return']

function menu(body) {
  return {
    state: 'menu',
    message: {
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body },
        action: {
          buttons: choices.map(title => ({
            type: 'reply', reply: { id: title.toLowerCase(), title }
          }))
        }
      }
    }
  }
}

function text(body, state = null) {
  return { state, message: { type: 'text', text: { body } } }
}

export function replyFor(message, state) {
  const { type, interactive } = message
  const input = type === 'text' && typeof message.text?.body === 'string'
    ? message.text.body.trim().toLowerCase() : ''
  if (input === 'hi') return menu('Hello! How can I help you?')
  if (!state) return null
  if (input === 'bye') return text('Goodbye!')

  const button = type === 'interactive' && interactive?.type === 'button_reply'
  if (!button && !input && type !== 'image' && type !== 'document') return null
  const id = button ? interactive.button_reply?.id : input
  const choice = choices.find(title => title.toLowerCase() === id)
  if (choice) return text(`${choice} selected. Please upload a photo or PDF of your invoice.`, choice)
  if (state === 'menu') return menu('Please choose Purchase, Sell, or Return.')

  const photo = type === 'image' && message.image?.id
  const pdf = type === 'document' && message.document?.id && message.document.mime_type === 'application/pdf'
  if (photo || pdf) return {
    ...text(`Invoice attachment received for ${state}. Send hi to start again.`),
    attachment: message[type]
  }
  return text('Please upload your invoice as a photo or PDF, or reply bye to cancel.', state)
}
