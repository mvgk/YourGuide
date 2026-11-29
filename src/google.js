// Google Workspace via service account med domain-wide delegation.
// Tokens laves med WebCrypto, så koden kører både i Cloudflare og i Node (tests).

export const SCOPES = {
  gmail: 'https://mail.google.com/',
  calendar: 'https://www.googleapis.com/auth/calendar',
  drive: 'https://www.googleapis.com/auth/drive',
};

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = (s) => b64url(enc.encode(s));

export class GoogleError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export class Google {
  constructor(saJson) {
    this.sa = typeof saJson === 'string' ? JSON.parse(saJson) : saJson;
    this.cache = new Map();
    this.key = null;
  }

  async #key() {
    if (!this.key) {
      const der = Uint8Array.from(atob(this.sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
      this.key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    }
    return this.key;
  }

  async token(scope, sub) {
    const cacheKey = `${scope}|${sub}`;
    const now = Math.floor(Date.now() / 1000);
    const hit = this.cache.get(cacheKey);
    if (hit && hit.exp - 60 > now) return hit.token;
    const unsigned = `${b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64urlText(JSON.stringify({
      iss: this.sa.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600, sub,
    }))}`;
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await this.#key(), enc.encode(unsigned));
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(sig)}` }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new GoogleError(`Google-login fejlede (${res.status}): ${j.error_description || j.error || ''}`, res.status);
    this.cache.set(cacheKey, { token: j.access_token, exp: now + (j.expires_in ?? 3600) });
    return j.access_token;
  }

  async call(service, sub, method, url, { json, body, headers = {}, raw = false } = {}) {
    const token = await this.token(SCOPES[service], sub);
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : body,
    });
    if (raw) return res;
    const text = await res.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
    if (!res.ok) throw new GoogleError(`Google ${service} svarede ${res.status}: ${data?.error?.message ?? String(text).slice(0, 200)}`, res.status);
    return data;
  }

  // ---------- Gmail ----------
  async listMessages(user, q, max = 25) {
    const r = await this.call('gmail', user, 'GET', `https://gmail.googleapis.com/gmail/v1/users/me/messages?${new URLSearchParams({ q, maxResults: String(max) })}`);
    return r.messages ?? [];
  }
  getMessage(user, id) {
    return this.call('gmail', user, 'GET', `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`);
  }
  sendMail(user, mail) {
    return this.call('gmail', user, 'POST', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { json: { raw: buildMime(mail) } });
  }
  getThread(user, threadId) {
    return this.call('gmail', user, 'GET', `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=full`);
  }
  // Gmail-mærke, fx "YourGuide/Forespørgsel". Id'er caches pr. navn.
  async label(user, name) {
    this.labels ??= new Map();
    if (this.labels.has(name)) return this.labels.get(name);
    const list = await this.call('gmail', user, 'GET', 'https://gmail.googleapis.com/gmail/v1/users/me/labels');
    let found = (list.labels ?? []).find((l) => l.name === name);
    if (!found) {
      found = await this.call('gmail', user, 'POST', 'https://gmail.googleapis.com/gmail/v1/users/me/labels', {
        json: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
      });
    }
    this.labels.set(name, found.id);
    return found.id;
  }
  async addLabel(user, messageId, name) {
    const id = await this.label(user, name);
    await this.call('gmail', user, 'POST', `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/modify`, { json: { addLabelIds: [id] } });
  }
  createDraft(user, mail, threadId) {
    return this.call('gmail', user, 'POST', 'https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
      json: { message: { raw: buildMime(mail), ...(threadId ? { threadId } : {}) } },
    });
  }

  // ---------- Kalender ----------
  async ensureCalendar(user, summary) {
    const list = await this.call('calendar', user, 'GET', 'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=owner');
    const found = (list.items ?? []).find((c) => c.summary === summary);
    if (found) return found.id;
    const cal = await this.call('calendar', user, 'POST', 'https://www.googleapis.com/calendar/v3/calendars', {
      json: { summary, timeZone: 'Europe/Copenhagen', description: 'Ture fra YourGuide-appen. Rettes i appen, ikke her.' },
    });
    return cal.id;
  }
  async upsertEvent(user, calendarId, event) {
    const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
    try {
      return await this.call('calendar', user, 'PUT', `${base}/${event.id}`, { json: event });
    } catch (err) {
      if (err.status !== 404) throw err;
      return this.call('calendar', user, 'POST', base, { json: event });
    }
  }
  async deleteEvent(user, calendarId, eventId) {
    try {
      await this.call('calendar', user, 'DELETE', `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`);
    } catch (err) {
      if (err.status !== 404 && err.status !== 410) throw err;
    }
  }
  async busy(user, timeMin, timeMax, calendarIds = ['primary']) {
    const r = await this.call('calendar', user, 'POST', 'https://www.googleapis.com/calendar/v3/freeBusy', {
      json: { timeMin, timeMax, timeZone: 'Europe/Copenhagen', items: calendarIds.map((id) => ({ id })) },
    });
    return Object.values(r.calendars ?? {}).flatMap((c) => c.busy ?? []);
  }

  // ---------- Drive ----------
  // `driveId` = en delt drev; uden den bruges brugerens Min Drev.
  async ensureFolder(user, name, parent = null, driveId = null) {
    const where = parent ?? driveId ?? 'root';
    const q = [`name = '${name.replace(/'/g, "\\'")}'`, "mimeType = 'application/vnd.google-apps.folder'", 'trashed = false', `'${where}' in parents`].join(' and ');
    const params = new URLSearchParams({ q, fields: 'files(id,name)', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(driveId ? { corpora: 'drive', driveId } : {}) });
    const r = await this.call('drive', user, 'GET', `https://www.googleapis.com/drive/v3/files?${params}`);
    if (r.files?.length) return r.files[0].id;
    const f = await this.call('drive', user, 'POST', 'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
      json: { name, mimeType: 'application/vnd.google-apps.folder', ...(where !== 'root' ? { parents: [where] } : {}) },
    });
    return f.id;
  }
  async uploadFile(user, { name, parent, mimeType, data }) {
    const boundary = `yg${crypto.randomUUID().replace(/-/g, '')}`;
    const meta = JSON.stringify({ name, parents: [parent] });
    const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
    const tail = enc.encode(`\r\n--${boundary}--`);
    const bytes = typeof data === 'string' ? enc.encode(data) : new Uint8Array(data);
    const body = new Uint8Array(head.length + bytes.length + tail.length);
    body.set(head, 0); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
    const f = await this.call('drive', user, 'POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
      body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    });
    return f.id;
  }
  // Filer (ikke mapper) direkte i en mappe, ældste først.
  async listFiles(user, folderId, driveId = null) {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
      fields: 'files(id,name,mimeType,size)', orderBy: 'createdTime', pageSize: '50',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(driveId ? { corpora: 'drive', driveId } : {}),
    });
    return (await this.call('drive', user, 'GET', `https://www.googleapis.com/drive/v3/files?${params}`)).files ?? [];
  }
  async download(user, fileId) {
    const res = await this.call('drive', user, 'GET', `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, { raw: true });
    if (!res.ok) throw new GoogleError(`Google drive svarede ${res.status} ved hentning af fil`, res.status);
    return new Uint8Array(await res.arrayBuffer());
  }
  async moveFile(user, fileId, from, to) {
    await this.call('drive', user, 'PATCH', `https://www.googleapis.com/drive/v3/files/${fileId}?addParents=${to}&removeParents=${from}&supportsAllDrives=true&fields=id`, { json: {} });
  }
  async getAttachment(user, messageId, attachmentId) {
    const r = await this.call('gmail', user, 'GET', `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
    return Uint8Array.from(atob(r.data.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  }

  async replaceFile(user, fileId, { mimeType, data }) {
    await this.call('drive', user, 'PATCH', `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&supportsAllDrives=true`, {
      body: typeof data === 'string' ? enc.encode(data) : data, headers: { 'Content-Type': mimeType },
    });
  }
}

// ---------- MIME ----------
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...enc.encode(s)))}?=`);

export function buildMime({ from, to, subject, text, inReplyTo }) {
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    '',
    btoa(String.fromCharCode(...enc.encode(text))).replace(/.{76}/g, '$&\r\n'),
  ];
  return b64urlText(lines.join('\r\n'));
}

// Gmail-svar → læsbare felter.
const dec = new TextDecoder();
const fromB64url = (s) => dec.decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));

function findPart(part, mime) {
  if (part.mimeType === mime && part.body?.data) return part;
  for (const p of part.parts ?? []) {
    const hit = findPart(p, mime);
    if (hit) return hit;
  }
  return null;
}

export function readMessage(msg) {
  const h = Object.fromEntries((msg.payload?.headers ?? []).map((x) => [x.name.toLowerCase(), x.value]));
  const plain = findPart(msg.payload ?? {}, 'text/plain');
  const html = plain ? null : findPart(msg.payload ?? {}, 'text/html');
  let body = plain ? fromB64url(plain.body.data) : html ? fromB64url(html.body.data) : msg.snippet ?? '';
  if (html) body = body.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const fromRaw = h.from ?? '';
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(fromRaw);
  return {
    id: msg.id,
    threadId: msg.threadId,
    messageIdHeader: h['message-id'] ?? null,
    subject: h.subject ?? '',
    fromName: m ? m[1].trim() : '',
    fromAddr: (m ? m[2] : fromRaw).trim().toLowerCase(),
    received: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : null,
    snippet: msg.snippet ?? '',
    body: body.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim(),
  };
}
