import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

const COOKIE = 'yg_session';
const MAX_AGE_S = 30 * 24 * 3600;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const sha = (s) => createHash('sha256').update(s).digest();
export const safeEqual = (a, b) => timingSafeEqual(sha(String(a)), sha(String(b)));

export class Auth {
  constructor({ password, secret }) {
    this.password = password;
    this.secret = secret;
    this.fails = new Map();
  }

  sign(exp) { return createHmac('sha256', this.secret).update(String(exp)).digest('hex'); }

  locked(ip) {
    const f = this.fails.get(ip);
    return Boolean(f && f.count >= MAX_FAILS && Date.now() < f.until);
  }

  // Returnerer en cookie-streng ved korrekt adgangskode, ellers null.
  login(ip, password, secure) {
    if (this.locked(ip)) return null;
    if (!safeEqual(password ?? '', this.password)) {
      const prev = this.fails.get(ip);
      const f = prev && Date.now() < prev.until ? prev : { count: 0, until: 0 };
      f.count += 1;
      f.until = Date.now() + LOCK_MS;
      this.fails.set(ip, f);
      return null;
    }
    this.fails.delete(ip);
    const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
    return `${COOKIE}=${exp}.${this.sign(exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure ? '; Secure' : ''}`;
  }

  logoutCookie() { return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`; }

  check(cookieHeader) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([0-9a-f]+)`).exec(cookieHeader ?? '');
    if (!m) return false;
    if (Number(m[1]) < Date.now() / 1000) return false;
    return safeEqual(m[2], this.sign(m[1]));
  }
}
