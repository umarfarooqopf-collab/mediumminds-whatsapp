const { SYSTEM_PROMPT } = require('./systemPrompt');

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
// Tried in order, once each, after the main model has failed.
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-2.5-flash-lite,gemini-3.1-flash-lite')
  .split(',')
  .map((m) => m.trim())
  .filter((m) => m && m !== MODEL);
const API = 'https://generativelanguage.googleapis.com/v1beta/models';
const HISTORY_LIMIT = 10; // messages kept per customer (user + assistant)
const MAX_CUSTOMERS = 5000; // in-memory cap; oldest conversation is dropped first
const TIMEOUT_MS = 15_000; // per request, so a stuck call falls through to the next try quickly
const RETRY_DELAY_MS = 2_000;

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Busy or rate limited: worth one retry on the same model.
const isBusy = (e) => e.status === 429 || e.status === 503;
// Bad key or bad request: every model would fail the same way, so stop.
const isFatal = (e) => e.status === 400 || e.status === 401 || e.status === 403;

const REPLY_SCHEMA = {
  type: 'OBJECT',
  properties: {
    reply: { type: 'STRING', description: 'The WhatsApp reply to send to the customer.' },
    wants_human: { type: 'BOOLEAN', description: 'True if the customer asked to talk to a human.' },
    transcript: { type: 'STRING', description: 'For a voice note: what the customer said, written out. Empty for text messages.' },
    lead_info_given: {
      type: 'BOOLEAN',
      description: 'True if, anywhere in this conversation, the customer has given their name or described a service or project they need.',
    },
  },
  required: ['reply', 'wants_human', 'transcript', 'lead_info_given'],
  propertyOrdering: ['transcript', 'reply', 'wants_human', 'lead_info_given'],
};

/**
 * Main model, then one retry after 2 s if it was busy (429/503), then each fallback
 * model once. Timeouts, server errors and unusable output fall through to the next try.
 *
 * @param {{system: string, contents: object[], schema: object}} request
 * @returns {Promise<object>} the model's JSON output, parsed
 */
async function askGeminiWithFallbacks(request) {
  const attempts = [MODEL, ...FALLBACK_MODELS];
  let lastError;
  for (let i = 0; i < attempts.length; i++) {
    try {
      return await askGemini(attempts[i], request);
    } catch (e) {
      lastError = e instanceof GeminiError ? e : new GeminiError('n/a', e.message);
      if (isFatal(lastError)) break;
      if (i === 0 && isBusy(lastError)) {
        await sleep(RETRY_DELAY_MS);
        try {
          return await askGemini(MODEL, request);
        } catch (e2) {
          lastError = e2 instanceof GeminiError ? e2 : new GeminiError('n/a', e2.message);
          if (isFatal(lastError)) break;
        }
      }
    }
  }
  throw lastError;
}

async function askGemini(model, { system, contents, schema }) {
  let res;
  try {
    res = await fetch(`${API}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { maxOutputTokens: 4096, responseMimeType: 'application/json', responseSchema: schema },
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
  try {
    const out = JSON.parse(text);
    if (!out || typeof out !== 'object') throw new Error();
    return out;
  } catch {
    throw new GeminiError(res.status, 'could not parse model output');
  }
}

async function askForReply(contents) {
  const out = await askGeminiWithFallbacks({ system: SYSTEM_PROMPT, contents, schema: REPLY_SCHEMA });
  if (typeof out.reply !== 'string' || !out.reply.trim()) throw new GeminiError('n/a', 'empty reply');
  return {
    reply: out.reply.trim(),
    wantsHuman: out.wants_human === true,
    transcript: typeof out.transcript === 'string' ? out.transcript.trim() : '',
    leadInfoGiven: out.lead_info_given === true,
  };
}

/** A copy of the customer's stored text history (oldest first). */
function getConversation(phone) {
  return (histories.get(phone) ?? []).map((m) => ({ ...m }));
}

/**
 * The bot's brain: answers one customer message with an AI reply.
 *
 * @param {object} input
 * @param {string} input.from  customer's WhatsApp number (wa_id)
 * @param {string} [input.text]  what they wrote
 * @param {{buffer: Buffer, mimeType: string}} [input.audio]  their voice note, sent to Gemini as audio
 * @returns {Promise<{reply: string, leadInfoGiven: boolean}|null>} the reply, or null if the
 *   AI call failed (send nothing). leadInfoGiven: the customer has given a name or described a need.
 */
function generateReply({ from, text, audio }) {
  const run = async () => {
    try {
      const parts = audio
        ? [{ inlineData: { mimeType: audio.mimeType.split(';')[0].trim() || 'audio/ogg', data: audio.buffer.toString('base64') } }]
        : [{ text: (text ?? '').trim() }];
      const contents = buildContents(getHistory(from), parts);
      const { reply, wantsHuman, transcript, leadInfoGiven } = await askForReply(contents);
      // History keeps text only: a voice note is stored as its transcript.
      const userText = audio ? transcript || '[voice note]' : text.trim();
      remember(from, userText, reply);
      if (wantsHuman) console.log(`HUMAN HANDOFF requested by customer ${from}`);
      return { reply, leadInfoGiven };
    } catch (e) {
      // Every model failed. Status and the API's error message only: never message contents or keys.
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

module.exports = { generateReply, buildContents, askGeminiWithFallbacks, getConversation, GeminiError };
