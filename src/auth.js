// Login med engangskode på mail. Kun adresser i ALLOWED_EMAILS kan logge ind.
// Koden sendes via Gmail fra brugerens egen postkasse; sessionen er en signeret cookie.

const COOKIE = 'yg_session';
const SESSION_DAYS = 180;
const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const allowedEmails = (env) => String(env.ALLOWED_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export async function startLogin({ env, repo, google, email, now = Date.now() }) {
  email = String(email ?? '').trim().toLowerCase();
  // Samme svar uanset om adressen er tilladt, så listen ikke kan gættes.
  if (!allowedEmails(env).includes(email)) return;
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
  await repo.putLoginCode(email, await hmac(env.SESSION_SECRET, `${email}:${code}`), now + CODE_MINUTES * 60_000);
  const text = `Din kode til YourGuide er ${code}\n\nKoden gælder i ${CODE_MINUTES} minutter. Har du ikke bedt om den, kan du se bort fra mailen.`;
  if (google) await google.sendMail(email, { from: email, to: email, subject: `YourGuide-kode: ${code}`, text });
  else console.log(`[login] kode til ${email}: ${code}`);
}

export async function finishLogin({ env, repo, email, code, secure, now = Date.now() }) {
  email = String(email ?? '').trim().toLowerCase();
  const row = await repo.loginCode(email);
  if (!row || row.expires < now || row.attempts >= MAX_ATTEMPTS) return null;
  if (!same(row.code_hash, await hmac(env.SESSION_SECRET, `${email}:${String(code ?? '').trim()}`))) {
    await repo.bumpLoginAttempt(email);
    return null;
  }
  await repo.clearLoginCode(email);
  return sessionCookie(env, email, secure, now);
}

export async function sessionCookie(env, email, secure, now = Date.now()) {
  const exp = Math.floor(now / 1000) + SESSION_DAYS * 86400;
  const payload = `${exp}.${btoa(email)}`;
  return `${COOKIE}=${payload}.${await hmac(env.SESSION_SECRET, payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`;
}

export const GOOGLE_DOMAIN = 'yourguide.dk';

// "Log ind med Google": ID-tokenet fra Googles redirect tjekkes hos Google (tokeninfo),
// og skal være til vores klient-id, have en bekræftet adresse i domænet og bære den nonce,
// browseren lavede, før den sendte brugeren til Google.
export async function googleLogin({ env, credential, nonce, secure }) {
  if (!env.GOOGLE_CLIENT_ID || !credential || !nonce) return null;
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  if (!res.ok) return null;
  const info = await res.json();
  const ok = info.aud === env.GOOGLE_CLIENT_ID
    && ['accounts.google.com', 'https://accounts.google.com'].includes(info.iss)
    && String(info.email_verified) === 'true'
    && info.hd === GOOGLE_DOMAIN
    && info.nonce === nonce
    && Number(info.exp) * 1000 > Date.now();
  const email = String(info.email ?? '').toLowerCase();
  if (!ok || !allowedEmails(env).includes(email)) return null;
  return sessionCookie(env, email, secure);
}

export const logoutCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

// Returnerer brugerens mail, hvis cookien er gyldig og adressen stadig er tilladt.
export async function sessionUser(env, cookieHeader, now = Date.now()) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([A-Za-z0-9+/=]+)\\.([0-9a-f]{64})`).exec(cookieHeader ?? '');
  if (!m) return null;
  if (Number(m[1]) < now / 1000) return null;
  if (!same(m[3], await hmac(env.SESSION_SECRET, `${m[1]}.${m[2]}`))) return null;
  const email = atob(m[2]);
  return allowedEmails(env).includes(email) ? email : null;
}

export async function safeEqual(a, b) { return same(await hmac('cmp', String(a)), await hmac('cmp', String(b))); }
