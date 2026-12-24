// Frames and speech of a video, and the speech of a voice message
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const ffmpegPath = require('ffmpeg-static');
const { transcribe } = require('./speech');

const MAX_FRAMES = 16; // about $0.002 for the whole video with Haiku
const FRAME_EDGE = 1280; // ingredient lists on screen have to stay readable
const run = promisify(execFile);
const ffmpeg = (...args) => run(ffmpegPath, ['-v', 'error', ...args], { timeout: 120_000 });

// Spreads `count` picks evenly over the list, always keeping the first and last item
function pickEvenly(list, count) {
  if (list.length <= count) return list;
  return Array.from({ length: count }, (_, i) => list[Math.round((i * (list.length - 1)) / (count - 1))]);
}

async function inTempDir(bytes, work) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-'));
  try {
    const input = path.join(dir, 'in');
    await fs.writeFile(input, bytes);
    return await work(dir, input);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// A small mono MP3: speech needs no more, and any source format becomes one Groq accepts
async function speechTrack(dir, input) {
  const out = path.join(dir, 'audio.mp3');
  await ffmpeg('-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '24k', out);
  return fs.readFile(out);
}

// Returns { frames, transcript }: JPEG frames in order, and the spoken words ('' for a silent or unreadable track)
const readVideo = (bytes, speechKey) => inTempDir(bytes, async (dir, input) => {
  const scale = `scale=w=${FRAME_EDGE}:h=${FRAME_EDGE}:force_original_aspect_ratio=decrease`;
  const audio = speechKey ? speechTrack(dir, input).then((mp3) => transcribe(mp3, speechKey)).catch((err) => {
    console.error('no speech', err.message.slice(0, 200)); // silent clips have no audio stream
    return '';
  }) : '';
  await ffmpeg('-i', input, '-vf', `fps=1/2,${scale}`, '-q:v', '4', path.join(dir, 'f%04d.jpg'));
  const names = async () => (await fs.readdir(dir)).filter((n) => n.endsWith('.jpg')).sort();
  // A clip shorter than a second has nothing at the two-second marks
  if (!(await names()).length) await ffmpeg('-i', input, '-vf', scale, '-frames:v', '1', path.join(dir, 'f0001.jpg'));
  const frames = await Promise.all(pickEvenly(await names(), MAX_FRAMES).map((n) => fs.readFile(path.join(dir, n))));
  return { frames, transcript: await audio };
});

// The words of a voice message or an audio file
const readSpeech = (bytes, speechKey) => inTempDir(bytes, async (dir, input) => transcribe(await speechTrack(dir, input), speechKey));

module.exports = { pickEvenly, readVideo, readSpeech };
