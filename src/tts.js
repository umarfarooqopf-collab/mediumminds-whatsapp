const { spawn } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

const OPENAI = 'https://api.openai.com/v1';

async function openaiError(res, what) {
  // Only the status and OpenAI's error code: no request contents.
  const body = await res.json().catch(() => ({}));
  return new Error(`${what} failed: ${res.status} ${body?.error?.code ?? body?.error?.type ?? ''}`.trim());
}

/** Speech -> text with OpenAI Whisper. Accepts WhatsApp's OGG/Opus voice notes. */
async function transcribe(audioBuffer, mimeType = 'audio/ogg') {
  const form = new FormData();
  form.append('model', 'whisper-1');
  form.append('file', new Blob([audioBuffer], { type: mimeType }), 'voice.ogg');
  const res = await fetch(`${OPENAI}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
  });
  if (!res.ok) throw await openaiError(res, 'Transcription');
  const { text } = await res.json();
  return (text ?? '').trim();
}

/** Text -> MP3 bytes with OpenAI tts-1. */
async function textToSpeech(text) {
  const res = await fetch(`${OPENAI}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'tts-1',
      voice: process.env.TTS_VOICE || 'alloy',
      input: text,
      response_format: 'mp3',
    }),
  });
  if (!res.ok) throw await openaiError(res, 'TTS');
  return Buffer.from(await res.arrayBuffer());
}

/** Any audio -> OGG/Opus mono (the format WhatsApp plays as a voice note). */
function toOggOpus(input) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-vn', '-ac', '1', '-ar', '48000',
      '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip',
      '-f', 'ogg', 'pipe:1',
    ]);
    const out = [];
    let err = '';
    ff.stdout.on('data', (d) => out.push(d));
    ff.stderr.on('data', (d) => { err += d; });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exited ${code}: ${err}`));
    });
    ff.stdin.on('error', () => {}); // ffmpeg may close stdin early; the close handler reports it
    ff.stdin.end(input);
  });
}

async function speechToOggOpus(text) {
  return toOggOpus(await textToSpeech(text));
}

module.exports = { transcribe, speechToOggOpus, toOggOpus };
