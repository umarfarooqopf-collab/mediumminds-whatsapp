const express = require('express');
const { isValidSignature, sendText, uploadVoice, sendAudio } = require('./whatsapp');
const { speechToOggOpus } = require('./tts');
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
  setImmediate(() => handleWebhook(req.body).catch((e) => console.error('Webhook handling failed:', e)));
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
        await handleMessage(msg).catch((e) => console.error(`Message ${msg.id} failed:`, e));
      }
    }
  }
}

async function handleMessage(msg) {
  const from = msg.from;

  if (msg.type === 'text') {
    const reply = await generateReply({ from, kind: 'text', text: msg.text.body });
    await sendText(from, reply);
    return;
  }

  if (msg.type === 'audio' && msg.audio?.voice) {
    const reply = await generateReply({ from, kind: 'voice', mediaId: msg.audio.id });
    try {
      const ogg = await speechToOggOpus(reply);
      const mediaId = await uploadVoice(ogg);
      await sendAudio(from, mediaId);
    } catch (e) {
      console.error('Voice reply failed, sending text instead:', e);
      await sendText(from, reply);
    }
    return;
  }

  console.log(`Ignoring message type "${msg.type}" from ${from}`);
}

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`WhatsApp bot listening on :${port}`));
