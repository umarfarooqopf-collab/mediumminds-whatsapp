const express = require('express');
const { isValidSignature, sendText, downloadMedia } = require('./whatsapp');
const { generateReply } = require('./reply');
const { captureLead } = require('./leads');

const app = express();

// Keep the raw bytes: the signature is computed over them, not over parsed JSON.
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get('/health', (_req, res) => res.json({ ok: true }));

// Meta's webhook verification handshake.
app.get('/api/whatsapp/webhook', (req, res) => {
  const token = req.query['hub.verify_token'];
  if (process.env.WA_VERIFY_TOKEN && token === process.env.WA_VERIFY_TOKEN) {
    return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
  }
  return res.sendStatus(403);
});

app.post('/api/whatsapp/webhook', (req, res) => {
  if (!isValidSignature(req.rawBody, req.get('X-Hub-Signature-256'))) {
    console.warn('Webhook rejected: bad or missing X-Hub-Signature-256');
    return res.sendStatus(401);
  }
  // Acknowledge at once; Meta retries if it doesn't get 200 quickly.
  res.sendStatus(200);
  setImmediate(() => handleWebhook(req.body).catch((e) => console.error('Webhook handling failed:', e.message)));
});

// Meta re-delivers on retries; skip message ids we've already handled.
const seen = new Set();
function firstTime(id) {
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > 1000) seen.delete(seen.values().next().value);
  return true;
}

async function handleWebhook(body) {
  if (body?.object !== 'whatsapp_business_account') return;
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const msg of change.value?.messages ?? []) {
        if (!firstTime(msg.id)) continue;
        await handleMessage(msg).catch((e) => console.error(`Message ${msg.id} failed:`, e.message));
      }
    }
  }
}

const ASK_TO_WRITE =
  "Sorry, we couldn't open your voice note. Please type your question and we'll reply right away.\n\n" +
  'Maazrat, hum aap ka voice note khol nahi sake. Meharbani karke apna sawal likh kar bhej dein.';

async function handleMessage(msg) {
  const from = msg.from;
  let result;

  if (msg.type === 'text') {
    result = await generateReply({ from, text: msg.text.body });
  } else if (msg.type === 'audio' && msg.audio?.voice) {
    // Voice note in -> sent to Gemini as audio -> text reply out.
    let audio;
    try {
      audio = await downloadMedia(msg.audio.id);
    } catch (e) {
      console.error('Voice note download failed:', e.message);
      await sendText(from, ASK_TO_WRITE);
      return;
    }
    result = await generateReply({ from, audio });
  } else {
    return; // Other message types (images, stickers, forwarded audio, ...) are ignored.
  }

  // null means the AI call failed or was rate limited: send nothing (the error is logged).
  if (!result) return;
  await sendText(from, result.reply);

  // After the reply is sent, in the background: never delays or blocks replies.
  if (result.leadInfoGiven) captureLead(from);
}

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`WhatsApp bot listening on :${port}`));
