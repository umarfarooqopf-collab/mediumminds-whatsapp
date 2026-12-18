const express = require('express');
const { isValidSignature, sendText, downloadMedia, uploadVoice, sendAudio } = require('./whatsapp');
const { transcribe, speechToOggOpus } = require('./tts');
const { generateReply } = require('./reply');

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
  "Sorry, we couldn't understand your voice note. Please type your question and we'll reply right away.\n\n" +
  'Maazrat, hum aap ka voice note samajh nahi sake. Meharbani karke apna sawal likh kar bhej dein.';

async function handleMessage(msg) {
  const from = msg.from;

  // Text in -> text out.
  if (msg.type === 'text') {
    const reply = await generateReply({ from, text: msg.text.body });
    await sendText(from, reply);
    return;
  }

  // Voice note in -> transcribe -> AI reply -> voice note out.
  if (msg.type === 'audio' && msg.audio?.voice) {
    let transcript = '';
    try {
      const { buffer, mimeType } = await downloadMedia(msg.audio.id);
      transcript = await transcribe(buffer, mimeType);
    } catch (e) {
      console.error('Voice note transcription failed:', e.message);
    }
    if (!transcript) {
      await sendText(from, ASK_TO_WRITE);
      return;
    }

    const reply = await generateReply({ from, text: transcript });
    try {
      const ogg = await speechToOggOpus(reply);
      const mediaId = await uploadVoice(ogg);
      await sendAudio(from, mediaId);
    } catch (e) {
      console.error('Voice reply failed, sending text instead:', e.message);
      await sendText(from, reply);
    }
  }
  // Other message types (images, stickers, forwarded audio, ...) are ignored.
}

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`WhatsApp bot listening on :${port}`));
