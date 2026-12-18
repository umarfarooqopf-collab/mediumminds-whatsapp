/**
 * The bot's brain. Put AI here later.
 *
 * @param {object} input
 * @param {string} input.from      sender's WhatsApp number (wa_id)
 * @param {"text"|"voice"} input.kind  what the user sent
 * @param {string} [input.text]    message text (for kind "text")
 * @param {string} [input.mediaId] WhatsApp media id of the voice note (for kind "voice")
 * @returns {Promise<string>} the reply text. For a voice note it is spoken back as audio.
 */
async function generateReply({ kind, text }) {
  // Placeholder replies. Swap for an AI call later. For a voice note,
  // download the audio by mediaId and transcribe it first.
  if (kind === 'voice') {
    return 'Thanks for your voice note! This is a placeholder reply from the MediumMinds bot.';
  }
  return `You said: "${text}". This is a placeholder reply from the MediumMinds bot.`;
}

module.exports = { generateReply };
