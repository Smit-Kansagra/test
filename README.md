# WhatsApp chatbot starter

## Tasks completed

- Built a Node.js server for Meta WhatsApp Cloud API using only built-in modules.
- Added webhook verification and signature checks in `webhook.js`. The bot ignores delivery updates and other phone number IDs.
- Send `hi` to see **Purchase**, **Sell**, and **Return**. Tap a button or type its label. The bot asks for an invoice photo or PDF. Send `bye` to cancel or `hi` to restart.
- The bot downloads JPEG, PNG and PDF invoices to `received/` beside `server.js` before confirming receipt. Filenames use a hash of the WhatsApp message ID so retries reuse the same path. Git ignores this folder. Keep it private and mount persistent storage there if the host uses an ephemeral filesystem.
- Added local settings in `.env`, a shareable `.env.example` and Git exclusions for secrets.
- Tested the conversation and webhook locally with simulated delivery. Both tests passed. Live WhatsApp delivery remains unverified.

## Run locally

Use Node.js 22 or newer. No package installation is required.

1. Open `.env`. If you cloned the project, copy `.env.example` to `.env` first.
2. Fill in the settings below. Keep credentials private.

| Setting | Value |
| --- | --- |
| WHATSAPP_ACCESS_TOKEN | Meta access token with WhatsApp messaging permission |
| WHATSAPP_PHONE_NUMBER_ID | Numeric sender phone number ID from WhatsApp API Setup, distinct from the phone number |
| META_APP_SECRET | App secret from your Meta app's basic settings |
| WEBHOOK_VERIFY_TOKEN | A random private string you choose and reuse in Meta's webhook settings |
| GRAPH_API_VERSION | Required. Match the version used by your Meta app, for example `v24.0`. |
| PORT | Local HTTP port, default 3000 |

3. Run `npm test` to test without credentials. Run `npm start` to start the configured server.
4. Expose port 3000 through a public HTTPS tunnel or deploy the server with HTTPS. Set the Meta WhatsApp callback URL to `https://your-host/webhook`.
5. Enter the same verify token, verify the callback and subscribe to the `messages` field. Ensure the app is subscribed to your WhatsApp Business Account.
6. Send `hi` to the configured WhatsApp number from an allowed test recipient. Select a button and send a sample invoice photo or PDF.

## Deploy on Render

1. In the web service's Environment settings, set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `META_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN` and `GRAPH_API_VERSION`. Leave `PORT` to Render. Keep `.env` out of Git.
2. Use `yarn start` as the start command and deploy the updated commit. The server reads environment variables directly and loads a local `.env` only if present.
3. Use `https://<your-service>.onrender.com/webhook` as the Meta callback URL. Opening the site root returns 404 by design.

## Starter limits

Sessions and message IDs stay in memory for about 30 minutes. Restarting clears both. Use shared persistent storage before running multiple instances.

See [Meta's text message request](https://www.postman.com/meta/whatsapp-business-platform/request/8gvd47s/send-text-message) for the outbound API format.
