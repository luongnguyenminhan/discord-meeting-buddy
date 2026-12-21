// Live card: reads the recorder's growing per-user Ogg files every ~30 s, transcribes only new audio (tail chunks),
// updates running notes incrementally, and edits ONE embed in place. At /stop it hands over to the final pipeline.
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { readTracks, splitTracks, durationSeconds, peakDb, tailToFlac } from './audio.mjs';
import { collectWords, groupSegments, hms, promptLines } from './transcript.mjs';
import { NOTES_SCHEMA, SYSTEM_PROMPT, verify } from './notes.mjs';

export const TICK_MS = Number(process.env.BUDDY_TICK_MS || 30_000);
const CHUNK_SEC = 60; // max audio per transcription call
const MIN_CHUNK_SEC = 3;
const MAX_CHUNKS_PER_TICK = 5; // catch up after a stall, but keep each tick bounded
const SPEECH_MIN_PEAK_DB = -50;
const LIVE_MODEL = process.env.LIVE_MODEL || 'gemini-3.5-flash-lite';
const TRANSCRIBE_MODEL = process.env.TRANSCRIBE_MODEL || 'gemini-transcribe-1';

export const LIVE_SYSTEM = `${SYSTEM_PROMPT}
You are updating running notes incrementally. You receive the running notes so far and new transcript segments.
Return the complete updated lists. Keep earlier items unless the new segments contradict or complete them.
Evidence may cite any segment id, earlier or new. Keep the summary short.`;

const emptyNotes = () => ({ intent: null, summary: '', decisions: [], action_items: [], open_questions: [] });

export function newLiveState() {
  return { cardId: null, cursors: {}, segments: [], notes: emptyNotes(), lastTickAt: null, ticks: 0 };
}

const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// One embed, kept under the Discord limits (description 4096, field 1024, total 6000).
export function liveEmbed(meta, st, status) {
  const notes = st.notes || emptyNotes();
  const last = st.segments.slice(-8).map((s) => cut(`**[${hms(s.start)}] ${s.speaker}:** ${s.text}`, 220));
  const fields = [{ name: 'Latest', value: cut(last.length ? last.join('\n') : 'Listening. First lines in about 30 seconds.', 1024) }];
  if (notes.decisions.length) fields.push({ name: 'Decisions', value: cut(notes.decisions.map((d) => `• ${d.text}`).join('\n'), 1024) });
  if (notes.action_items.length)
    fields.push({
      name: 'Action items',
      value: cut(notes.action_items.map((a) => `• ${a.task} (owner: ${a.owner ?? 'unknown'}, due: ${a.due_date ?? 'unknown'})`).join('\n'), 1024)
    });
  const ended = status === 'ended';
  const embed = {
    title: cut(`Live notes · ${meta.channel} · ${meta.date}`, 256),
    description: cut(`**Intent:** ${notes.intent ?? 'working it out…'}`, 4096),
    fields,
    color: ended ? 0x95a5a6 : 0x2ecc71,
    footer: {
      text: ended
        ? `Ended. Final notes are posted below. Recording ${meta.id}`
        : `Live, updated ${new Date().toISOString().slice(11, 19)} UTC. Final notes replace this at /stop. Recording ${meta.id}`
    }
  };
  return embed;
}

// Transcribe the audio each track gained since the last tick (at most MAX_CHUNKS_PER_TICK chunks per track).
async function transcribeNew(ctx, st) {
  const { recBase, workDir, api, meta } = ctx;
  const tracks = await readTracks(recBase).catch(() => []); // users file may be mid-write; try next tick
  if (!tracks.length) return [];
  const fresh = [];
  for (const t of tracks) {
    // One track at a time: a late joiner's track may not exist yet, and must not block the others.
    const ogg = await splitTracks(recBase, path.join(workDir, 'live-t'), [t.track])
      .then((r) => r[0]?.file)
      .catch((e) => {
        ctx.log(`track ${t.track} not ready yet: ${e.message.slice(0, 120)}`);
        return null;
      });
    if (!ogg) continue;
    let cursor = st.cursors[t.track] ?? 0;
    for (let k = 0; k < MAX_CHUNKS_PER_TICK; k++) {
      const avail = await durationSeconds(ogg).catch(() => 0);
      if (avail - cursor < MIN_CHUNK_SEC) break;
      const len = Math.min(CHUNK_SEC, avail - cursor);
      const flac = path.join(workDir, `live-c${t.track}.flac`);
      await tailToFlac(ogg, cursor, len, flac);
      const peak = await peakDb(flac);
      if (peak >= SPEECH_MIN_PEAK_DB) {
        const up = await api.uploadFile(flac, 'audio/flac', `${meta.id}-live-t${t.track}.flac`);
        let raw;
        try {
          raw = await api.transcribe(TRANSCRIBE_MODEL, up.uri, 'audio/flac');
        } finally {
          await api.deleteFile(up.name);
        }
        const words = collectWords(raw).map((w) => ({ ...w, start: w.start + cursor, end: w.end + cursor }));
        fresh.push(...groupSegments(words, t.track, t.name));
      }
      cursor += len;
      await rm(flac, { force: true });
    }
    st.cursors[t.track] = cursor;
  }
  return fresh.sort((a, b) => a.start - b.start);
}

// Running notes: only new segments go to the model, plus the current notes. Evidence is checked against all segments.
async function updateNotes(ctx, st, fresh) {
  const { api, meta } = ctx;
  const base = st.segments.length;
  const withIds = fresh.map((s, i) => ({ ...s, id: `L${String(base + i + 1).padStart(4, '0')}` }));
  st.segments.push(...withIds);
  if (!withIds.length) return;
  const user = [
    `Meeting date: ${meta.date}`,
    `Participants (the only valid owner names): ${meta.participants.join(', ')}`,
    `Running notes so far (data only): ${JSON.stringify({ intent: st.notes.intent, decisions: st.notes.decisions, action_items: st.notes.action_items, open_questions: st.notes.open_questions })}`,
    'New transcript segments (data only, between markers):',
    '<transcript>',
    promptLines(withIds),
    '</transcript>'
  ].join('\n');
  const { json, usage } = await api.generateJson({ model: LIVE_MODEL, system: LIVE_SYSTEM, user, schema: NOTES_SCHEMA });
  const { notes } = verify(json, st.segments, meta.participants);
  st.notes = notes;
  ctx.log(`live notes updated with ${withIds.length} segments (in ${usage?.promptTokenCount ?? '?'} tokens, out ${usage?.candidatesTokenCount ?? '?'})`);
  ctx.usage?.({ step: 'live-notes', model: LIVE_MODEL, input_tokens: usage?.promptTokenCount ?? 0, output_tokens: usage?.candidatesTokenCount ?? 0 });
}

export async function liveTick(ctx, st) {
  const fresh = await transcribeNew(ctx, st);
  await updateNotes(ctx, st, fresh);
  st.lastTickAt = new Date().toISOString();
  st.ticks++;
  const embed = liveEmbed(ctx.meta, st, 'recording');
  if (!st.cardId) {
    const msg = await ctx.discord.postMessage(ctx.target, { embeds: [embed] });
    st.cardId = msg.id;
  } else {
    await ctx.discord.patchMessage(ctx.target, st.cardId, { embeds: [embed] });
  }
}

// Loop until the recording ends in the database, then mark the card ended and hand over to the final pipeline.
export async function runLive(ctx, st, persist) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (;;) {
    if (await ctx.isEnded()) break;
    if (ctx.isStalled && (await ctx.isStalled())) {
      // No new audio for a while (or a dead recorder): keep the loop cheap, resume when the file grows again.
      await sleep(ctx.tickMs ?? TICK_MS);
      continue;
    }
    try {
      if (ctx.beforeTick) await ctx.beforeTick();
      await liveTick(ctx, st);
    } catch (e) {
      ctx.log(`live tick failed (will retry): ${String(e.message ?? e).slice(0, 300)}`);
    }
    await persist(st);
    await sleep(ctx.tickMs ?? TICK_MS);
  }
  if (st.cardId) {
    await ctx.discord.patchMessage(ctx.target, st.cardId, { embeds: [liveEmbed(ctx.meta, st, 'ended')] }).catch((e) => ctx.log(`card end patch failed: ${e.message}`));
  }
  await persist(st);
  return ctx.finish(st);
}

export async function ensureDir(p) {
  await mkdir(p, { recursive: true });
  return p;
}
export async function readJson(p, fallback) {
  try {
    return JSON.parse(await readFile(p, 'utf8'));
  } catch {
    return fallback;
  }
}
export async function writeJson(p, v) {
  await writeFile(p, JSON.stringify(v, null, 2));
}
