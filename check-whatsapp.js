const { WHATSAPP_ACCESS_TOKEN, GRAPH_API_VERSION, WHATSAPP_PHONE_NUMBER_ID } = process.env
try {
  const url = new URL(`https://graph.facebook.com/${GRAPH_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}`)
  url.searchParams.set('fields', 'health_status,status,account_mode')
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + WHATSAPP_ACCESS_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(15000)
  })
  const data = await response.json()
  if (!response.ok) throw new Error(`Meta HTTP ${response.status}, code ${data.error?.code ?? 'unknown'}`)
  const health = data.health_status
  console.log('Phone:', data.status, data.account_mode, 'Messaging:', health.can_send_message)
  for (const entity of health.entities) {
    console.log(entity.entity_type, entity.can_send_message)
    if (entity.can_send_message === 'AVAILABLE') continue
    for (const issue of entity.errors ?? []) {
      console.log(issue.error_code, issue.error_description, issue.possible_solution ?? '')
    }
  }
  if (health.can_send_message === 'BLOCKED') process.exitCode = 1
} catch (error) {
  console.error('WhatsApp status check failed:', error.message)
  process.exitCode = 1
}
