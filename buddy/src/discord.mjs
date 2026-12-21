// Discord REST helpers. Every request sends empty allowed_mentions. Retries once on 429.
const API = 'https://discord.com/api/v10';

async function call(method, route, { json = null, form = null, timeoutMs = 60_000 } = {}) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('DISCORD_BOT_TOKEN is not set');
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { Authorization: `Bot ${token}` };
    let body;
    if (form) body = form;
    else if (json) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await fetch(`${API}${route}`, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 429 && attempt === 0) {
      const j = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, Math.ceil((j.retry_after ?? 1) * 1000)));
      continue;
    }
    if (!res.ok) throw new Error(`Discord ${method} ${route.split('/').slice(0, 4).join('/')} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? null : res.json();
  }
  throw new Error('Discord request failed after retry');
}

// New message, optionally with one file attachment. Returns the message JSON (has id).
export async function postMessage(channelId, { content = '', embeds = [], file = null }) {
  const payload = { content, embeds, allowed_mentions: { parse: [] } };
  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  if (file) form.append('files[0]', new Blob([file.data], { type: 'text/markdown' }), file.name);
  return call('POST', `/channels/${channelId}/messages`, { form });
}

// Edit one of our messages in place. Embeds only, no attachments.
export async function patchMessage(channelId, messageId, { content = '', embeds = [] }) {
  return call('PATCH', `/channels/${channelId}/messages/${messageId}`, { json: { content, embeds, allowed_mentions: { parse: [] } } });
}

// Read-only: text and announcement channels of a guild, sorted by position.
export async function listTextChannels(guildId) {
  const all = await call('GET', `/guilds/${guildId}/channels`);
  return all.filter((c) => c.type === 0 || c.type === 5).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}
