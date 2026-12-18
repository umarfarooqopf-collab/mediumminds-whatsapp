const crypto = require('node:crypto');

const GRAPH = 'https://graph.facebook.com/v21.0';

/** True if X-Hub-Signature-256 matches HMAC-SHA256(rawBody, WA_APP_SECRET). */
function isValidSignature(rawBody, header) {
  const secret = process.env.WA_APP_SECRET;
  if (!secret || !rawBody || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(
    'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex'),
  );
  const given = Buffer.from(header);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function graph(path, options) {
  const res = await fetch(`${GRAPH}/${process.env.WA_PHONE_NUMBER_ID}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, ...options.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Graph ${path} ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

function sendMessage(payload) {
  return graph('/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...payload }),
  });
}

function sendText(to, text) {
  return sendMessage({ to, type: 'text', text: { body: text } });
}

/** Upload OGG/Opus bytes to /media; returns the media id. */
async function uploadVoice(oggBuffer) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'audio/ogg');
  form.append('file', new Blob([oggBuffer], { type: 'audio/ogg' }), 'reply.ogg');
  const { id } = await graph('/media', { method: 'POST', body: form });
  return id;
}

function sendAudio(to, mediaId) {
  return sendMessage({ to, type: 'audio', audio: { id: mediaId } });
}

module.exports = { isValidSignature, sendText, uploadVoice, sendAudio };
