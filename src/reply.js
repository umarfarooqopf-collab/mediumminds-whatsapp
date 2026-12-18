const { SYSTEM_PROMPT } = require('./systemPrompt');

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const API = 'https://generativelanguage.googleapis.com/v1beta/models';
const HISTORY_LIMIT = 10; // messages kept per customer (user + assistant)
const MAX_CUSTOMERS = 5000; // in-memory cap; oldest conversation is dropped first
const TIMEOUT_MS = 60_000;

// phone number -> [{ role: 'user' | 'assistant', content: string }], oldest first. Lost on restart.
const histories = new Map();
// phone number -> promise chain, so one customer's messages are answered in order.
const queues = new Map();

function getHistory(phone) {
  const h = histories.get(phone) ?? [];
  histories.delete(phone); // re-insert below so Map order = least recently active first
  histories.set(phone, h);
  if (histories.size > MAX_CUSTOMERS) histories.delete(histories.keys().next().value);
  return h;
}

function remember(phone, userText, replyText) {
  const h = getHistory(phone);
  h.push({ role: 'user', content: userText }, { role: 'assistant', content: replyText });
  while (h.length > HISTORY_LIMIT) h.shift(); // pairs are removed together, so h always starts with a user turn
}

/**
 * Makes the conversation valid for Gemini: no empty content, starts with a user
 * turn, strictly alternates user/model, and ends with the new customer message.
 * Consecutive turns with the same role are merged into one.
 *
 * @param {Array<{role: string, content: string}>} history  stored text history
 * @param {Array<object>} newParts  Gemini parts for the new message (text and/or audio)
 */
function buildContents(history, newParts) {
  const out = [];
  const add = (role, parts) => {
    if (!parts.length) return;
    const prev = out.at(-1);
    if (prev && prev.role === role) prev.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const { role, content } of history) {
    if (role !== 'user' && role !== 'assistant') continue;
    const text = typeof content === 'string' ? content.trim() : '';
    if (text) add(role === 'assistant' ? 'model' : 'user', [{ text }]);
  }
  const parts = newParts.filter((p) => (p.text ?? '').trim() || p.inlineData?.data);
  add('user', parts);
  while (out.length && out[0].role !== 'user') out.shift();
  if (!parts.length || !out.length || out.at(-1).role !== 'user') throw new Error('No customer message to answer');
  return out;
}

class GeminiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function askGemini(contents) {
  let res;
  try {
    res = await fetch(`${API}/${encodeURIComponent(MODEL)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: {
          maxOutputTokens: 4096,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              reply: { type: 'STRING', description: 'The WhatsApp reply to send to the customer.' },
              wants_human: { type: 'BOOLEAN', description: 'True if the customer asked to talk to a human.' },
              transcript: { type: 'STRING', description: 'For a voice note: what the customer said, written out. Empty for text messages.' },
            },
            required: ['reply', 'wants_human', 'transcript'],
            propertyOrdering: ['transcript', 'reply', 'wants_human'],
          },
        },
      }),
    });
  } catch (e) {
    throw new GeminiError('network', e.name === 'TimeoutError' ? 'request timed out' : e.message);
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new GeminiError(res.status, body?.error?.message ?? res.statusText);

  if (body.promptFeedback?.blockReason) throw new GeminiError(res.status, `prompt blocked: ${body.promptFeedback.blockReason}`);
  const candidate = body.candidates?.[0];
  if (candidate?.finishReason && candidate.finishReason !== 'STOP') {
    throw new GeminiError(res.status, `finishReason ${candidate.finishReason}`);
  }
  const text = (candidate?.content?.parts ?? []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
  let out;
  try {
    out = JSON.parse(text);
  } catch {
    throw new GeminiError(res.status, 'could not parse model output');
  }
  if (typeof out.reply !== 'string' || !out.reply.trim()) throw new GeminiError(res.status, 'empty reply');
  return {
    reply: out.reply.trim(),
    wantsHuman: out.wants_human === true,
    transcript: typeof out.transcript === 'string' ? out.transcript.trim() : '',
  };
}

/**
 * The bot's brain: answers one customer message with an AI reply.
 *
 * @param {object} input
 * @param {string} input.from  customer's WhatsApp number (wa_id)
 * @param {string} [input.text]  what they wrote
 * @param {{buffer: Buffer, mimeType: string}} [input.audio]  their voice note, sent to Gemini as audio
 * @returns {Promise<string|null>} the reply text, or null if the AI call failed (send nothing)
 */
function generateReply({ from, text, audio }) {
  const run = async () => {
    try {
      const parts = audio
        ? [{ inlineData: { mimeType: audio.mimeType.split(';')[0].trim() || 'audio/ogg', data: audio.buffer.toString('base64') } }]
        : [{ text: (text ?? '').trim() }];
      const contents = buildContents(getHistory(from), parts);
      const { reply, wantsHuman, transcript } = await askGemini(contents);
      // History keeps text only: a voice note is stored as its transcript.
      const userText = audio ? transcript || '[voice note]' : text.trim();
      remember(from, userText, reply);
      if (wantsHuman) console.log(`HUMAN HANDOFF requested by customer ${from}`);
      return reply;
    } catch (e) {
      // Status and the API's error message only: never message contents or keys.
      const status = e instanceof GeminiError ? e.status : 'n/a';
      console.error(`AI reply failed: status=${status} message="${String(e.message).slice(0, 300)}"`);
      return null;
    }
  };
  const next = (queues.get(from) ?? Promise.resolve()).then(run);
  queues.set(from, next);
  next.finally(() => { if (queues.get(from) === next) queues.delete(from); });
  return next;
}

module.exports = { generateReply, buildContents };
