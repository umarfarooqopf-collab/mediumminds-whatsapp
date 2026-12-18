const { spawn } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

/** Text -> MP3 bytes, using OpenAI TTS. */
async function textToSpeech(text) {
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.TTS_MODEL || 'gpt-4o-mini-tts',
      voice: process.env.TTS_VOICE || 'alloy',
      input: text,
      response_format: 'mp3',
    }),
  });
  if (!res.ok) throw new Error(`TTS failed ${res.status}: ${await res.text()}`);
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

module.exports = { speechToOggOpus, toOggOpus };
