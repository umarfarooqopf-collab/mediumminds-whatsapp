const Anthropic = require('@anthropic-ai/sdk');
const { SYSTEM_PROMPT } = require('./systemPrompt');

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const HISTORY_LIMIT = 10; // messages kept per customer (user + assistant)
const MAX_CUSTOMERS = 5000; // in-memory cap; oldest conversation is dropped first

const client = new Anthropic(); // reads ANTHROPIC_API_KEY

const FALLBACK_REPLY =
  'Sorry, something went wrong on our side. Please try again in a moment, or contact us at info@mediumminds.com / +92 313 9833396.';

// phone number -> [{ role, content }], oldest first. Lost on restart.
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
 * Makes the conversation valid for the Messages API: no empty content, starts with
 * a user message, strictly alternates user/assistant, and ends with the new user message.
 * Consecutive messages with the same role are merged into one.
 */
function buildMessages(history, userText) {
  const out = [];
  for (const { role, content } of [...history, { role: 'user', content: userText }]) {
    if (role !== 'user' && role !== 'assistant') continue;
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) continue;
    const prev = out.at(-1);
    if (prev && prev.role === role) prev.content += `\n\n${text}`;
    else out.push({ role, content: text });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length || out.at(-1).role !== 'user') throw new Error('No customer message to answer');
  return out;
}

async function askClaude(phone, userText) {
  const messages = buildMessages(getHistory(phone), userText);
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 2000,
    system: SYSTEM_PROMPT,
    cache_control: { type: 'ephemeral' },
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            reply: { type: 'string', description: 'The WhatsApp reply to send to the customer.' },
            wants_human: { type: 'boolean', description: 'True if the customer asked to talk to a human.' },
          },
          required: ['reply', 'wants_human'],
          additionalProperties: false,
        },
      },
    },
    // If Claude Sonnet 5.5 declines a request, the API retries it on a fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages,
  });

  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
    throw new Error(`Claude stopped: ${response.stop_reason}`);
  }
  const text = response.content.find((b) => b.type === 'text')?.text;
  const out = JSON.parse(text);
  if (typeof out.reply !== 'string' || !out.reply.trim()) throw new Error('Claude returned an empty reply');
  return { reply: out.reply.trim(), wantsHuman: out.wants_human === true };
}

/**
 * The bot's brain: answers one customer message with an AI reply.
 *
 * @param {object} input
 * @param {string} input.from  customer's WhatsApp number (wa_id)
 * @param {string} input.text  what they wrote, or the transcript of their voice note
 * @returns {Promise<string>} the reply text
 */
function generateReply({ from, text }) {
  const run = async () => {
    try {
      const { reply, wantsHuman } = await askClaude(from, text);
      remember(from, text, reply);
      if (wantsHuman) console.log(`HUMAN HANDOFF requested by customer ${from}`);
      return reply;
    } catch (e) {
      console.error('AI reply failed:', errorSummary(e));
      return FALLBACK_REPLY;
    }
  };
  const next = (queues.get(from) ?? Promise.resolve()).then(run);
  queues.set(from, next);
  next.finally(() => { if (queues.get(from) === next) queues.delete(from); });
  return next;
}

// Error type, status and the API's own error message only: never the request,
// so no message contents, keys or system prompt reach the logs.
function errorSummary(e) {
  if (e instanceof Anthropic.APIError) {
    const apiMessage = e.error?.error?.message;
    const detail = typeof apiMessage === 'string' ? ` message="${apiMessage.slice(0, 300)}"` : '';
    return `${e.constructor.name} status=${e.status ?? 'n/a'}${detail}`;
  }
  if (e instanceof SyntaxError) return 'Could not parse Claude output';
  return e?.message ?? String(e);
}

module.exports = { generateReply, buildMessages };
