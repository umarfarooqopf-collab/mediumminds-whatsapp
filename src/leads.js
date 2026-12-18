const { askGeminiWithFallbacks, getConversation, GeminiError } = require('./reply');

const FIELDS = ['name', 'service', 'details', 'deadline', 'language'];
const WEBHOOK_TIMEOUT_MS = 10_000;

const EXTRACT_PROMPT = `You extract sales lead details from a WhatsApp conversation between a customer and MediumMinds, an IT company.
Return JSON with these fields, each a short string, or an empty string if the customer has not said it:
- name: the customer's name, as they gave it.
- service: the service they want, in a few words (for example "Mobile App Development", "Thesis writing", "FYP project").
- details: a one-sentence description of what they need.
- deadline: when they need it, in their words (for example "by 15 March", "within 2 weeks").
- language: the language the customer writes or speaks in: English, Urdu, Roman Urdu, or Pashto.
Use only what the customer said. Never guess. Write name, service, details, and deadline in English, except the name, which stays as given.`;

const LEAD_SCHEMA = {
  type: 'OBJECT',
  properties: Object.fromEntries(FIELDS.map((f) => [f, { type: 'STRING' }])),
  required: FIELDS,
  propertyOrdering: FIELDS,
};

// phone -> last lead sent (merged fields). In memory, so after a restart a lead is sent once more.
const sentLeads = new Map();
// phone -> promise chain, so a customer's lead updates run one at a time, in order.
const queues = new Map();

function clean(value) {
  return typeof value === 'string' ? value.trim().slice(0, 1000) : '';
}

async function extractAndSend(phone) {
  const url = process.env.LEAD_WEBHOOK_URL;
  if (!url) return;
  const conversation = getConversation(phone);
  if (!conversation.length) return;

  // The conversation goes to Gemini as one transcript; the extractor never talks to the customer.
  const transcript = conversation
    .map((m) => `${m.role === 'assistant' ? 'MediumMinds' : 'Customer'}: ${m.content}`)
    .join('\n');
  let extracted;
  try {
    extracted = await askGeminiWithFallbacks({
      system: EXTRACT_PROMPT,
      contents: [{ role: 'user', parts: [{ text: transcript }] }],
      schema: LEAD_SCHEMA,
    });
  } catch (e) {
    console.error(`Lead extraction failed: status=${e instanceof GeminiError ? e.status : 'n/a'}`);
    return;
  }

  // Merge with what was sent before: only the last 10 messages are kept, so an
  // older name or need must not be wiped by an empty value.
  const previous = sentLeads.get(phone) ?? {};
  const lead = {};
  for (const f of FIELDS) lead[f] = clean(extracted[f]) || previous[f] || '';

  if (!lead.name && !lead.service && !lead.details) return;
  if (FIELDS.every((f) => lead[f] === (previous[f] ?? ''))) return; // unchanged: nothing to send

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      body: JSON.stringify({ phone, ...lead, secret: process.env.LEAD_SECRET ?? '' }),
    });
  } catch (e) {
    console.error(`Lead webhook failed: status=${e.name === 'TimeoutError' ? 'timeout' : 'network'}`);
    return;
  }
  if (!res.ok) {
    console.error(`Lead webhook failed: status=${res.status}`);
    return;
  }
  sentLeads.set(phone, lead); // only after a successful send, so a failed send is retried next time
}

/** Extract the customer's lead and send it to LEAD_WEBHOOK_URL if it changed. Fire and forget. */
function captureLead(phone) {
  if (!process.env.LEAD_WEBHOOK_URL) return;
  const next = (queues.get(phone) ?? Promise.resolve())
    .then(() => extractAndSend(phone))
    .catch(() => console.error('Lead capture failed: status=n/a'));
  queues.set(phone, next);
  next.finally(() => { if (queues.get(phone) === next) queues.delete(phone); });
}

module.exports = { captureLead };
