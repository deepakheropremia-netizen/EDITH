// Password login for the hosted (cloud) version. Stateless: a signed cookie, so it works on serverless.
// Fails closed: if APP_PASSWORD is missing or too short, every request is refused.
import crypto from 'node:crypto';

const COOKIE = 'edith_session';
const MAX_AGE = 30 * 24 * 3600; // 30 days
const password = () => process.env.APP_PASSWORD || '';
export const authConfigured = () => password().length >= 8;

const key = () =>
  crypto.createHash('sha256').update(`edith-session:${process.env.SESSION_SECRET || ''}:${password()}`).digest();
const sign = (v) => crypto.createHmac('sha256', key()).update(v).digest('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const checkPassword = (input) => {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(input), h(password()));
};

const makeToken = () => {
  const exp = String(Math.floor(Date.now() / 1000) + MAX_AGE);
  return `${exp}.${sign(exp)}`;
};
function verifyToken(tok) {
  const [exp, sig] = String(tok || '').split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, sign(exp));
}

function cookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
export const isAuthed = (req) => authConfigured() && verifyToken(cookies(req.headers.cookie)[COOKIE]);

const cookieHeader = (value, maxAge) =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

// Simple per-instance brute-force brake (serverless instances each keep their own count).
const fails = new Map();
const WINDOW_MS = 15 * 60 * 1000, MAX_FAILS = 8;
const clientIp = (req) =>
  String(req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '?').split(',')[0].trim();
function blocked(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > WINDOW_MS) { fails.delete(ip); return false; }
  return f.count >= MAX_FAILS;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > WINDOW_MS) fails.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

// Call after express.json(). Locks everything except the login page and login endpoints.
export function installAuth(app) {
  app.use((req, res, next) => {
    if (!authConfigured()) {
      return res.status(503).type('text').send('Edith is locked: set APP_PASSWORD (at least 8 characters) in the environment.');
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try { ok = new URL(origin).host === req.headers.host; } catch { /* bad origin */ }
        if (!ok) return res.status(403).json({ error: 'Bad origin' });
      }
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
        return res.status(415).json({ error: 'JSON required' });
      }
    }
    next();
  });

  app.get('/api/auth', (req, res) => res.json({ authed: isAuthed(req) }));

  app.post('/api/login', async (req, res) => {
    const ip = clientIp(req);
    if (blocked(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const given = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!checkPassword(given)) {
      noteFail(ip);
      await new Promise((r) => setTimeout(r, 500));
      return res.status(401).json({ error: 'Wrong password' });
    }
    fails.delete(ip);
    res.setHeader('Set-Cookie', cookieHeader(makeToken(), MAX_AGE));
    res.json({ ok: true });
  });

  app.post('/api/logout', (_req, res) => {
    res.setHeader('Set-Cookie', cookieHeader('', 0));
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    if (isAuthed(req) || req.path === '/login.html') return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
    return res.redirect('/login.html');
  });
}
