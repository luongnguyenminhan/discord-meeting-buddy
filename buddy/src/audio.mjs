// Raw multi-track recording -> per-user tracks (oggsplit, recorder track format) -> 16 kHz mono FLAC (ffmpeg).
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
// Splitter binary: OGGSPLIT_BIN, or `oggsplit` on PATH. SPLITTER_DIR sets its working directory (default: the process cwd).
const OGGSPLIT = process.env.OGGSPLIT_BIN || 'oggsplit';
const SPLITTER_DIR = process.env.SPLITTER_DIR || undefined;

// Recording .users file (recorder track map): lines of `"<track>":{...}`, first line is track 0. Same parse as the recorder image splitter.
export async function readTracks(recFileBase) {
  const data = await readFile(`${recFileBase}.users`, 'utf8');
  const map = JSON.parse(`{${data}}`);
  return Object.entries(map)
    .map(([track, u]) => ({
      track: parseInt(track, 10),
      id: u.id,
      name: (u.globalName || u.username || `user ${u.id}`).toString(),
      username: u.username
    }))
    .filter((t) => t.track !== 0 && t.id);
}

export async function splitTracks(recFileBase, outPrefix, trackNumbers) {
  if (!trackNumbers.length) return [];
  await run(OGGSPLIT, [recFileBase, outPrefix, ...trackNumbers.map(String)], { cwd: SPLITTER_DIR, timeout: 30 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
  const out = [];
  for (const n of trackNumbers) {
    const file = `${outPrefix}${n}.ogg`;
    await stat(file);
    out.push({ track: n, file });
  }
  return out;
}

export async function toFlac(oggFile, flacFile) {
  await run('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-i', oggFile, '-ac', '1', '-ar', '16000', '-c:a', 'flac', flacFile], { timeout: 30 * 60 * 1000 });
  return flacFile;
}

export async function durationSeconds(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(stdout.trim()) || 0;
}

// Peak level in dBFS. Tracks that never rise above the threshold are skipped (no speech, no cost).
export async function peakDb(file) {
  const { stderr } = await run('ffmpeg', ['-nostdin', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { timeout: 10 * 60 * 1000 }).catch((e) => ({ stderr: e.stderr ?? '' }));
  const m = /max_volume: (-?[\d.]+) dB/.exec(stderr);
  return m ? parseFloat(m[1]) : -Infinity;
}

// Seek into a (possibly still growing) Ogg file and write [startSec, startSec+lenSec) as 16 kHz mono FLAC.
export async function tailToFlac(oggFile, startSec, lenSec, flacFile) {
  await run('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-ss', String(startSec), '-t', String(lenSec), '-i', oggFile, '-ac', '1', '-ar', '16000', '-c:a', 'flac', flacFile], { timeout: 5 * 60 * 1000 });
  return flacFile;
}
