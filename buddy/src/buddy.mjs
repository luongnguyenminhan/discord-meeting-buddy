// Buddy sidecar. Modes:
//   node src/buddy.mjs                 poll the recorder database (recorder Recording table): live cards for running recordings, final notes at /stop
//   node src/buddy.mjs once <id>       final notes for one recording (manual retry)
//   node src/buddy.mjs test <fixture>  final pipeline on a fixture; no Discord post (add --live for real Gemini)
//   node src/buddy.mjs channels        list text channels of the allowed guild (read-only)
import { mkdir, readFile, writeFile, appendFile, rm, readdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTracks, splitTracks, toFlac, durationSeconds, peakDb } from './audio.mjs';
import * as gem from './gemini.mjs';
import { collectWords, groupSegments, mergeSegments, toMarkdown } from './transcript.mjs';
import { NOTES_SCHEMA, SYSTEM_PROMPT, userPrompt, verify, buildEmbed } from './notes.mjs';
import { postMessage, patchMessage, listTextChannels } from './discord.mjs';
import { runLive, newLiveState, TICK_MS, ensureDir, readJson, writeJson } from './live.mjs';

const REC_DIR = process.env.REC_DIR || '/data/rec';
const OUT_ROOT = process.env.OUT_ROOT || '/buddy/out';
const WORK_ROOT = process.env.WORK_ROOT || '/buddy/work';
const STATE_DIR = path.dirname(process.env.STATE_FILE || '/buddy/state/state.json');
const STATE_FILE = process.env.STATE_FILE || '/buddy/state/state.json';
const LIVE_DIR = path.join(STATE_DIR, 'live');
const POLL_MS = 10_000;
const STALL_SEC = 15 * 60; // live loop idles when the data file has not grown for this long
const NEW_SEC = 30 * 60; // a recording opened this recently starts a live card even before any speech
const TRANSCRIBE_MODEL = process.env.TRANSCRIBE_MODEL || 'gemini-transcribe-1';
const NOTES_MODEL = process.env.NOTES_MODEL || 'gemini-3.8-flash';
const SPEECH_MIN_PEAK_DB = -50;
const PRICE = {
  transcribe: { 'gemini-transcribe-1': 1.25, 'gemini-3.5-transcribe': 2.0 },
  notesIn: parseFloat(process.env.PRICE_NOTES_IN_PER_M ?? '0.75'),
  notesOut: parseFloat(process.env.PRICE_NOTES_OUT_PER_M ?? '3.75')
};
const ID_RE = /^[A-Za-z0-9_-]+$/;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const posting = () => process.env.BUDDY_POST === '1';
const textTarget = () => process.env.BUDDY_TEXT_CHANNEL_ID || '';

async function readState() {
  return readJson(STATE_FILE, { processed: {} });
}
// Read-modify-write, one at a time, because live and final tasks finish concurrently.
let stateLock = Promise.resolve();
function withState(fn) {
  stateLock = stateLock.then(async () => {
    const st = await readState();
    const out = await fn(st);
    await mkdir(path.dirname(STATE_FILE), { recursive: true });
    await writeFile(STATE_FILE, JSON.stringify(st, null, 2));
    return out;
  });
  return stateLock;
}
async function usage(outDir, row) {
  await appendFile(path.join(outDir, '..', 'usage.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
}
let liveApi = gem;
export function setApiForTest(a) {
  liveApi = a;
}

function allowedGuild(guildId) {
  const list = (process.env.BUDDY_ALLOWED_GUILD_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return !!guildId && list.includes(guildId);
}

// Final notes for one recording: transcript, notes, one embed plus transcript file, then audio cleanup.
export async function processRecording(id, { api = liveApi, recDir = REC_DIR, outRoot = OUT_ROOT, post = false, target: targetOverride = null, tracksOverride = null, test = false } = {}) {
  if (!ID_RE.test(id)) throw new Error(`refusing unsafe recording id ${id}`);
  const recBase = path.join(recDir, `${id}.ogg`);
  const outDir = path.join(outRoot, test ? 'test' : '', id);
  const workDir = path.join(WORK_ROOT, id);
  await mkdir(outDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  const info = tracksOverride ? tracksOverride.info : JSON.parse(await readFile(`${recBase}.info`, 'utf8'));
  const meta = {
    id,
    channel: info.channelExtra?.name ?? info.channel ?? 'voice channel',
    channelId: info.channelExtra?.id ?? info.channelId,
    guildId: info.guildExtra?.id,
    date: (info.startTime ?? new Date().toISOString()).slice(0, 10)
  };
  const target = targetOverride || textTarget() || meta.channelId;
  const tracks = tracksOverride ? tracksOverride.tracks : await readTracks(recBase);
  meta.participants = [...new Set(tracks.map((t) => t.name))];
  const spent = { audioSeconds: 0, transcribeTokens: 0, notesIn: 0, notesOut: 0, skippedTracks: 0 };

  try {
    const parts = [];
    const split = tracksOverride ? tracks.map((t) => ({ track: t.track, file: t.file })) : await splitTracks(recBase, path.join(workDir, 't'), tracks.map((t) => t.track));
    for (const t of tracks) {
      const s = split.find((x) => x.track === t.track);
      const flac = path.join(workDir, `t${t.track}.flac`);
      await toFlac(s.file, flac);
      const peak = await peakDb(flac);
      if (peak < SPEECH_MIN_PEAK_DB) {
        spent.skippedTracks++;
        continue;
      }
      const sec = await durationSeconds(flac);
      spent.audioSeconds += sec;
      parts.push({ ...t, flac, sec });
    }

    const segs = [];
    for (const p of parts) {
      const up = await api.uploadFile(p.flac, 'audio/flac', `${id}-t${p.track}.flac`);
      let raw;
      try {
        raw = await api.transcribe(TRANSCRIBE_MODEL, up.uri, 'audio/flac');
      } finally {
        await api.deleteFile(up.name);
      }
      await writeFile(path.join(workDir, `raw-t${p.track}.json`), JSON.stringify(raw));
      spent.transcribeTokens += Math.round(p.sec * 25);
      segs.push(...groupSegments(collectWords(raw), p.track, p.name));
    }
    const merged = mergeSegments(segs);
    await usage(outDir, { recording: id, step: 'transcribe', model: TRANSCRIBE_MODEL, audio_seconds: Math.round(spent.audioSeconds), tracks: parts.length, skipped_silent: spent.skippedTracks, est_input_tokens: spent.transcribeTokens, est_usd: +((spent.transcribeTokens * (PRICE.transcribe[TRANSCRIBE_MODEL] ?? 0)) / 1e6).toFixed(4) });
    await writeFile(path.join(outDir, 'transcript.md'), toMarkdown(meta, merged));
    await writeFile(path.join(outDir, 'segments.json'), JSON.stringify(merged, null, 1));

    let notes;
    if (merged.length) {
      const { json, usage: u } = await api.generateJson({ model: NOTES_MODEL, system: SYSTEM_PROMPT, user: userPrompt(meta, merged), schema: NOTES_SCHEMA });
      const v = verify(json, merged, meta.participants);
      notes = v.notes;
      spent.notesIn = u?.promptTokenCount ?? 0;
      spent.notesOut = u?.candidatesTokenCount ?? 0;
      await usage(outDir, { recording: id, step: 'notes', model: NOTES_MODEL, input_tokens: spent.notesIn, output_tokens: spent.notesOut, est_usd: +((spent.notesIn * PRICE.notesIn + spent.notesOut * PRICE.notesOut) / 1e6).toFixed(5), ...v.stats });
    } else {
      notes = { intent: null, summary: 'No speech was detected in this recording.', decisions: [], action_items: [], open_questions: [] };
    }
    await writeFile(path.join(outDir, 'notes.json'), JSON.stringify(notes, null, 2));

    const embed = buildEmbed(meta, notes);
    const file = { name: `transcript-${id}.md`, data: await readFile(path.join(outDir, 'transcript.md')) };
    if (!post) {
      await writeFile(path.join(outDir, 'discord-payload.json'), JSON.stringify({ channelId: target, embeds: [embed] }, null, 2));
      return { status: 'dry-run', outDir, notes };
    }
    if (!allowedGuild(meta.guildId)) return { status: 'skipped', reason: 'guild not in BUDDY_ALLOWED_GUILD_IDS' };
    await postMessage(target, { embeds: [embed], file });
    await cleanup(id, recDir);
    return { status: 'posted', outDir, target };
  } catch (e) {
    const reason = String(e.message ?? e).slice(0, 300);
    log(`recording ${id} failed: ${reason}`);
    if (post && allowedGuild(meta.guildId)) {
      await postMessage(target, { content: `Notes for this recording failed: ${reason}. The audio is kept for a retry.` }).catch((err) => log('could not post failure line', err.message));
    }
    return { status: 'failed', reason };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

// Delete raw and cooked audio for this recording only. Transcript and notes stay in buddy/out.
export async function cleanup(id, recDir) {
  for (const f of await readdir(recDir).catch(() => [])) if (f === `${id}.ogg` || f.startsWith(`${id}.ogg.`)) await rm(path.join(recDir, f), { force: true });
  const outputDir = process.env.OUTPUT_DIR || '/data/output';
  for (const f of await readdir(outputDir).catch(() => [])) if (f.startsWith(id)) await rm(path.join(outputDir, f), { recursive: true, force: true });
}


async function buildMeta(id) {
  const info = JSON.parse(await readFile(path.join(REC_DIR, `${id}.ogg.info`), 'utf8'));
  return {
    id,
    channel: info.channelExtra?.name ?? info.channel ?? 'voice channel',
    channelId: info.channelExtra?.id,
    guildId: info.guildExtra?.id,
    date: (info.startTime ?? new Date().toISOString()).slice(0, 10),
    participants: []
  };
}

// Only one Discord writer for the live card. Without BUDDY_POST=1 the card is written to a local file instead.
function discordAdapter(id) {
  if (posting()) return { postMessage, patchMessage };
  const logFile = path.join(OUT_ROOT, id, 'discord-dryrun.jsonl');
  const write = async (kind, channelId, body) => {
    await ensureDir(path.dirname(logFile));
    await appendFile(logFile, JSON.stringify({ kind, channelId, body, at: new Date().toISOString() }) + '\n');
    return { id: `dry-${Date.now()}` };
  };
  return {
    postMessage: (c, b) => write('post', c, { ...b, file: b.file ? b.file.name : null }),
    patchMessage: (c, m, b) => write('patch', c, { messageId: m, ...b })
  };
}

const running = new Map();

export function startLive(db, row, { final = false } = {}) {
  const id = row.id;
  const p = (async () => {
    await ensureDir(LIVE_DIR);
    const liveFile = path.join(LIVE_DIR, `${id}.json`);
    const st = await readJson(liveFile, newLiveState());
    const meta = await buildMeta(id);
    const target = textTarget() || meta.channelId;
    const ctx = {
      meta,
      recBase: path.join(REC_DIR, `${id}.ogg`),
      workDir: await ensureDir(path.join(WORK_ROOT, id)),
      api: liveApi,
      discord: discordAdapter(id),
      target,
      tickMs: TICK_MS,
      log: (m) => log(`[${id}] ${m}`),
      usage: (row2) => usage(path.join(OUT_ROOT, id), { recording: id, ...row2 }).catch(() => {}),
      isEnded: async () => {
        const r = await db.query(`SELECT "endedAt" FROM "Recording" WHERE id = $1`, [id]);
        return !!r.rows[0]?.endedAt;
      },
      isStalled: async () => {
        const s = await stat(path.join(REC_DIR, `${id}.ogg.data`)).catch(() => null);
        return !!s && Date.now() - s.mtimeMs > STALL_SEC * 1000;
      },
      beforeTick: async () => {
        const tracks = await readTracks(ctx.recBase).catch(() => null);
        if (tracks) ctx.meta.participants = [...new Set(tracks.map((t) => t.name))];
      },
      finish: async (live) => {
        log(`[${id}] recording ended; final notes`);
        const res = await processRecording(id, { post: posting(), target });
        await withState((s) => {
          s.processed[id] = { status: res.status, reason: res.reason ?? null, at: new Date().toISOString(), live: !!live.cardId };
        });
        log(`[${id}] final: ${res.status}${res.reason ? ' (' + res.reason + ')' : ''}`);
        return res;
      }
    };
    log(`[${id}] ${final ? 'final only' : 'live card'} started (target ${target})`);
    await runLive(ctx, st, (s) => writeJson(liveFile, s));
  })().catch((e) => log(`[${id}] task error: ${e.message}`)).finally(() => running.delete(id));
  running.set(id, p);
  return p;
}

async function pollOnce(db) {
  const st = await readState();
  if (!st.cutoff) {
    await withState((s) => {
      s.cutoff = new Date().toISOString();
    });
    log(`cutoff set; recordings that ended before this are backlog (use "once <id>" to process one)`);
  }
  const cutoff = (await readState()).cutoff;
  const { rows } = await db.query(
    `SELECT id, "channelId", "guildId", "endedAt", "createdAt" FROM "Recording"
     WHERE "createdAt" > now() - interval '3 days' ORDER BY "createdAt"`
  );
  for (const r of rows) {
    if ((await readState()).processed[r.id] || running.has(r.id) || !ID_RE.test(r.id)) continue;
    if (!(await stat(path.join(REC_DIR, `${r.id}.ogg.info`)).then(() => true, () => false))) continue;
    if (!allowedGuild(r.guildId)) continue;
    if (!r.endedAt) {
      if (process.env.BUDDY_LIVE !== '1') continue;
      // Running: a live state file (resume after a restart) or opened in the last 30 minutes.
      const resume = await stat(path.join(LIVE_DIR, `${r.id}.json`)).then(() => true, () => false);
      if (!resume && Date.now() - new Date(r.createdAt).getTime() > NEW_SEC * 1000) continue;
      startLive(db, r);
    } else {
      if (new Date(r.endedAt) <= new Date(cutoff)) continue;
      startLive(db, r, { final: true }); // runs the final step (with a card update if one exists)
    }
  }
}

async function connectDb() {
  const { Client } = createRequire(import.meta.url)(process.env.PG_MODULE || 'pg');
  const db = new Client({ host: process.env.DB_HOST || 'db', port: 5432, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD, database: process.env.POSTGRES_DB || process.env.POSTGRES_USER });
  await db.connect();
  return db;
}

async function runTest(fixturePath, live) {
  const fx = JSON.parse(await readFile(fixturePath, 'utf8'));
  const base = path.dirname(path.resolve(fixturePath));
  const api = live
    ? liveApi
    : {
        uploadFile: async (p) => ({ uri: `mock://file#${path.basename(p).match(/t(\d+)\.flac$/)?.[1]}`, name: 'files/mock' }),
        deleteFile: async () => {},
        transcribe: async (_m, u) => fx.transcripts[u.split('#')[1]] ?? fx.transcripts.default,
        generateJson: async () => ({ json: fx.notes, usage: fx.usage ?? null })
      };
  const tracksOverride = {
    info: { channelExtra: { id: fx.channelId ?? '0', name: fx.channel ?? 'test-channel' }, guildExtra: { id: fx.guildId ?? '0' }, startTime: fx.startTime ?? new Date().toISOString() },
    tracks: fx.tracks.map((t) => ({ track: t.track, name: t.name, id: t.id ?? String(t.track), file: path.resolve(base, t.file) }))
  };
  const res = await processRecording(fx.id ?? 'testrec', { api, tracksOverride, test: true, outRoot: OUT_ROOT, recDir: '/nonexistent', post: false });
  log('test result', res.status, res.outDir ?? res.reason ?? '');
}

async function listChannels() {
  const guild = (process.env.BUDDY_ALLOWED_GUILD_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean)[0];
  if (!guild) throw new Error('BUDDY_ALLOWED_GUILD_IDS is empty');
  const chans = await listTextChannels(guild);
  for (const c of chans) console.log(`${c.id}\t${c.type === 5 ? 'announcement' : 'text'}\t#${c.name}`);
}

async function main() {
  const [mode, arg, flag] = process.argv.slice(2);
  if (mode === 'test') return void (await runTest(arg, flag === '--live'));
  if (mode === 'channels') return void (await listChannels());
  if (mode === 'once') {
    const res = await processRecording(arg, { post: posting(), target: textTarget() || null });
    log('once', arg, res.status, res.reason ?? '');
    return;
  }
  const db = await connectDb();
  log(`buddy poll started; posting ${posting() ? 'ON' : 'OFF'}; live ${process.env.BUDDY_LIVE === '1' ? 'ON' : 'OFF'}; notes ${NOTES_MODEL}; text target ${textTarget() || '(voice channel)'}`);
  for (;;) {
    await pollOnce(db).catch((e) => log('poll error', e.message));
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    log('fatal', e.message);
    process.exit(1);
  });
}
