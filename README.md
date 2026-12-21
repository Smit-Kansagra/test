# WhatsApp chatbot starter

## Tasks completed

- Built a Node.js server for Meta WhatsApp Cloud API using only built-in modules.
- Added webhook verification and signature checks in `webhook.js`. The bot ignores delivery updates and other phone number IDs.
- Send `hi` to see **Purchase**, **Sell**, and **Return**. Tap a button or type its label. The bot asks for an invoice photo or PDF. Send `bye` to cancel or `hi` to restart.
- The bot downloads JPEG, PNG and PDF invoices to `received/` beside `server.js` before confirming receipt. Filenames use a hash of the WhatsApp message ID so retries reuse the same path. Git ignores this folder. Keep it private and mount persistent storage there if the host uses an ephemeral filesystem.
- Added local settings in `.env`, a shareable `.env.example` and Git exclusions for secrets.
- Tested the conversation and webhook locally with simulated delivery. Both tests passed. Live WhatsApp delivery remains unverified.

## Invoice text extraction

After saving each upload, the server queues local extraction and confirms receipt without waiting for OCR. Look for UTF-8 text beside the original, for example `received/<hash>.jpg.txt` or `received/<hash>.pdf.txt`. Keep both files private. The bot sends only the receipt confirmation to WhatsApp.

PDF.js reads embedded text on each page. Tesseract.js uses the bundled English model for photos and PDF pages without text. Pages are separated by form feeds. A page containing both embedded text and a scanned image may omit the image text. Check totals and invoice numbers against the original.

The server processes one invoice at a time. Extraction accepts up to 25 MiB and 25 PDF pages, with a two-minute timeout per file. Failure or empty output leaves the original and logs its path. Restarting drops queued work. To retry locally, run `node ocr.js received/example.pdf received/example.pdf.txt` with the actual paths. The command requires a new output file.

## SQLite invoices

The server creates `received/invoices.sqlite` at startup. After successful extraction, it inserts one row in `invoices` per upload. The hashed filename (`source`) prevents duplicate rows on webhook retries. The standalone OCR command only writes text.

- `type` comes from the WhatsApp selection (Sell, Purchase or Return).
- `name` uses a labeled supplier for Purchase or customer for Sell and Return, with a generic Name fallback.
- `amount` stores the labeled invoice total as decimal text with two fractional digits to preserve precision.
- `date` stores YYYY-MM-DD. Numeric dates default to day first unless the four-digit year comes first.
- `extracted_text` preserves the full text for review. Unrecognized fields remain NULL.

Check parsed fields against the invoice before using them. Keep the database private and mount persistent storage for the entire `received/` directory.

## Run locally

Use Node.js 22.13 or newer. Run `npm ci` to install dependencies and the English model.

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
2. Use `npm ci` as the build command and `npm start` as the start command. The server reads environment variables directly and loads a local `.env` only if present.
3. Use `https://<your-service>.onrender.com/webhook` as the Meta callback URL. Opening the site root returns 404 by design.

## Copy uploads to a PC

Back up any existing Render uploads before redeploying. Render's default filesystem is temporary. For durable storage, mount a persistent disk at the server's `received/` directory.

1. Create a private `.env.sync` in the project directory on your PC. Set `UPLOAD_SYNC_URL` to your HTTPS service origin and `UPLOAD_SYNC_TOKEN` to 64 random lowercase hexadecimal characters. Generate a token with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Keep this file out of Git.
2. Set the same `UPLOAD_SYNC_TOKEN` in Render's Environment settings and deploy the updated code. Anyone with this token can download all invoice images and PDFs. Without a valid configured token the download route stays disabled.
3. Run `npm run sync` on your PC for one download or `npm run sync -- --watch` to check every minute until Ctrl+C. Polling can keep a Render service awake. The PC must be online during sync.

Files go into the local `received/` directory. Sync skips existing filenames and leaves remote copies intact. It excludes OCR output and SQLite records. Files lost on Render before a sync cannot be recovered through this command.

## Starter limits

Sessions and message IDs stay in memory for about 30 minutes. Restarting clears both. Use shared persistent storage before running multiple instances.

See [Meta's text message request](https://www.postman.com/meta/whatsapp-business-platform/request/8gvd47s/send-text-message) for the outbound API format.
