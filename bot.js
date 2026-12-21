export function replyFor(text, active) {
  const input = text.trim()
  if (/^hi$/i.test(input)) return { text: "Hi! What's your name? Reply bye to end the chat.", active: true }
  if (!active || !input) return null
  if (/^bye$/i.test(input)) return { text: "Goodbye!", active: false }
  if (input.length > 60) return { text: "Please enter a shorter name or reply bye.", active: true }
  return { text: `Nice to meet you, ${input}! Send hi to chat again.`, active: false }
}
