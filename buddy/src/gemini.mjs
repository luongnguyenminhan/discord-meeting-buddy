// Gemini REST client: Files API upload, transcription (Interactions API), notes (generateContent).
// Reads the key from GEMINI_API_KEY only. Never logs it.
import { readFile } from 'node:fs/promises';

const BASE = 'https://generativelanguage.googleapis.com';

function key() {
  const k = process.env.GEMINI_API_KEY;
  if (!k) throw new Error('GEMINI_API_KEY is not set');
  return k;
}

async function jsonOrThrow(res, what) {
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status} ${JSON.stringify(body.error?.message ?? body).slice(0, 300)}`);
  return body;
}

// Resumable upload, then poll until ACTIVE.
export async function uploadFile(path, mimeType, displayName) {
  const bytes = await readFile(path);
  const start = await fetch(`${BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key(),
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.length),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ file: { display_name: displayName } })
  });
  if (!start.ok) await jsonOrThrow(start, 'files start');
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!uploadUrl) throw new Error('files start returned no upload url');
  const up = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(bytes.length),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize'
    },
    body: bytes
  });
  const { file } = await jsonOrThrow(up, 'files upload');
  let info = file;
  for (let i = 0; i < 60 && info.state && info.state !== 'ACTIVE'; i++) {
    if (info.state === 'FAILED') throw new Error('file processing failed');
    await new Promise((r) => setTimeout(r, 2000));
    info = await jsonOrThrow(await fetch(`${BASE}/v1beta/${info.name}`, { headers: { 'x-goog-api-key': key() } }), 'files get');
  }
  return { uri: info.uri, name: info.name, bytes: bytes.length };
}

export async function deleteFile(name) {
  await fetch(`${BASE}/v1beta/${name}`, { method: 'DELETE', headers: { 'x-goog-api-key': key() } }).catch(() => {});
}

// Word-level verbatim transcript. Returns the raw interaction JSON.
export async function transcribe(model, uri, mimeType) {
  const res = await fetch(`${BASE}/v1beta/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: [{ type: 'audio', uri, mime_type: mimeType }],
      generation_config: { transcription_config: { mode: { type: 'verbatim', timestamp_granularities: ['word'] } } }
    }),
    signal: AbortSignal.timeout(20 * 60 * 1000)
  });
  return jsonOrThrow(res, `transcribe ${model}`);
}

// Structured output with a response schema. Returns { json, usage }.
export async function generateJson({ model, system, user, schema }) {
  const res = await fetch(`${BASE}/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.1 }
    }),
    signal: AbortSignal.timeout(5 * 60 * 1000)
  });
  const body = await jsonOrThrow(res, `generate ${model}`);
  const text = (body.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`notes model returned non-JSON (${text.length} chars)`);
  }
  return { json, usage: body.usageMetadata ?? null };
}
