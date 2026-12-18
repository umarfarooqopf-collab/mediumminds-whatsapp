const crypto = require('node:crypto');

const GRAPH = 'https://graph.facebook.com/v21.0';
const auth = () => ({ Authorization: `Bearer ${process.env.WA_TOKEN}` });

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

async function graphError(res, what) {
  // Only Meta's error code and status: no message contents or tokens.
  const body = await res.json().catch(() => ({}));
  const e = body?.error ?? {};
  return new Error(`Graph ${what} failed: ${res.status} code=${e.code ?? '?'} ${e.type ?? ''}`.trim());
}

async function graph(path, options) {
  const res = await fetch(`${GRAPH}/${process.env.WA_PHONE_NUMBER_ID}${path}`, {
    ...options,
    headers: { ...auth(), ...options.headers },
  });
  if (!res.ok) throw await graphError(res, path);
  return res.json();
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

/** Download a customer's media: look up its URL by media id, then fetch it with the token. */
async function downloadMedia(mediaId) {
  const meta = await fetch(`${GRAPH}/${mediaId}`, { headers: auth() });
  if (!meta.ok) throw await graphError(meta, 'media lookup');
  const { url, mime_type } = await meta.json();
  const file = await fetch(url, { headers: auth() });
  if (!file.ok) throw new Error(`Media download failed: ${file.status}`);
  return { buffer: Buffer.from(await file.arrayBuffer()), mimeType: mime_type || 'audio/ogg' };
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

module.exports = { isValidSignature, sendText, downloadMedia, uploadVoice, sendAudio };
