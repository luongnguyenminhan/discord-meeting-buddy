// Word timings (Gemini word_info annotations) -> speaker-labelled segments -> one time-ordered transcript.

// Walk any JSON and collect objects that carry word offsets.
export function collectWords(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => collectWords(n, out));
  else if (node && typeof node === 'object') {
    if (('start_offset' in node || 'end_offset' in node) && typeof node.text === 'string' && node.text.trim()) {
      out.push({ text: node.text.trim(), start: secs(node.start_offset), end: secs(node.end_offset) });
    } else for (const v of Object.values(node)) collectWords(v, out);
  }
  return out;
}

function secs(v) {
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v ?? '').replace(/s$/, ''));
  return Number.isFinite(n) ? n : 0;
}

// Group words into utterances: new segment on a pause over 1.2 s or after 40 words.
export function groupSegments(words, track, speaker, maxGap = 1.2, maxWords = 40) {
  const segs = [];
  let cur = null;
  for (const w of words) {
    if (cur && (w.start - cur.end > maxGap || cur.words.length >= maxWords)) {
      segs.push(cur);
      cur = null;
    }
    if (!cur) cur = { track, speaker, start: w.start, end: w.end, words: [] };
    cur.words.push(w.text);
    cur.end = Math.max(cur.end, w.end);
  }
  if (cur) segs.push(cur);
  return segs.map((s) => ({ track, speaker, start: s.start, end: s.end, text: s.words.join(' ') }));
}

export function mergeSegments(segs) {
  const sorted = [...segs].sort((a, b) => a.start - b.start || a.track - b.track);
  return sorted.map((s, i) => ({ id: `S${String(i + 1).padStart(3, '0')}`, ...s }));
}

export function hms(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [h, m, s % 60].map((x) => String(x).padStart(2, '0')).join(':');
}

// Prompt-ready lines. The transcript text is data, shown inside delimiters.
export function promptLines(segs) {
  return segs.map((s) => `${s.id} [${hms(s.start)}] ${s.speaker}: ${s.text}`).join('\n');
}

export function toMarkdown(meta, segs) {
  const lines = [`# Transcript: ${meta.channel} (${meta.date})`, '', `Recording ${meta.id}. Times are from the start of the recording.`, ''];
  for (const s of segs) lines.push(`**[${hms(s.start)}] ${s.speaker}:** ${s.text}`, '');
  return lines.join('\n');
}
