# WhatsApp invoice review

## Manual intake

Run the webhook on the computer with the model and the received folder. A separate Render instance cannot see files on your PC.

1. Send `hi` on WhatsApp and select Purchase, Sell or Return. The bot gives a unique reference for this chat. The server also prints it.
2. Manually copy the invoice into `received/` beside `server.js`. Use the reference as the filename, for example `received/90a1bc23d45ef678.pdf`. Keep the original extension (.jpg, .jpeg, .png or .pdf). For slow copies, use a temporary extension and rename after the copy completes. Use one file per reference.
3. The bot checks automatically after selection. Sending an attachment is optional. It acknowledges WhatsApp attachments without downloading them. Files with unrelated names are ignored to avoid sending invoices to the wrong chat.
4. Watch the terminal for file detection, PaddleOCR start and completion, and Meta acceptance. WhatsApp shows the OCR text and a review of the type, name, amount and date. Long OCR text arrives in separate messages before the buttons. Tap **Changes** and send one or more lines like these in one message.

   ```text
   Name: Ravi
   Amount: 1250.50
   Date: 2026-12-21
   ```

5. Tap **Approve** on the latest review to insert one row into `received/invoices.sqlite`. **Not approve** discards the draft. Both leave the original file in place. Send `hi` to restart or `bye` to cancel.

Local PaddleOCR-VL-1.6 reads images and rendered PDF pages. The worker handles one file at a time, up to 25 MiB and 25 pages, with no OCR timeout. A stalled job can block later invoices. Labeled supplier or customer names, totals and dates are parsed from OCR text. Numeric dates default to day first unless the year comes first. Missing fields show as Unknown and save as NULL. Amounts use decimal text with two fractional digits. Approval saves the reviewed fields, original OCR text and unique filename. No draft text files are created. Keep the entire folder private.

Waiting and review sessions expire after 30 minutes of inactivity. The timer pauses while an invoice is queued or being read. Server restarts clear all sessions. To retry, start a new chat and use its new reference. A new reference counts as a new invoice, even for identical contents.

## Run locally

Use Node.js 22.13 or newer and run `npm ci`. Install Python dependencies with `python -m pip install -r requirements.txt`. Put the complete model including model.safetensors in `PaddleOCR-VL-1.6/` beside the server. Set `OCR_PYTHON` in .env to the full path of the Python interpreter with the dependencies, or leave it unset to use python. The worker uses CUDA when available and otherwise uses CPU.

Run `npm test` for simulated webhook and database tests. To include real model inference in PowerShell, run the following commands.

```powershell
$env:TEST_OCR='1'
node --env-file=.env test.js
```

Create a private .env file with these settings.

| Setting | Value |
| --- | --- |
| WHATSAPP_ACCESS_TOKEN | Meta access token with WhatsApp messaging permission |
| WHATSAPP_PHONE_NUMBER_ID | Numeric sender phone number ID from WhatsApp API Setup, distinct from the phone number |
| META_APP_SECRET | App secret from your Meta app's basic settings |
| WEBHOOK_VERIFY_TOKEN | A random private string you choose and reuse in Meta's webhook settings |
| GRAPH_API_VERSION | Required. Match the version used by your Meta app, for example `v24.0`. |
| PORT | Local HTTP port, default 3000 |


Run `npm start`. Expose the port through an HTTPS tunnel. Set the Meta WhatsApp callback URL to `https://your-host/webhook`, enter the matching verify token and subscribe to messages. Ensure the app is subscribed to your WhatsApp Business Account.

Legacy upload sync and the standalone Tesseract CLI are separate utilities. The manual WhatsApp workflow uses neither.
