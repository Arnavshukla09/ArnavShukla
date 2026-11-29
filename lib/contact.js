const { createHash } = require('node:crypto');

const MAX_BODY_BYTES = 32 * 1024;
const WINDOW_MS = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@<>(),:;"\\]+@[^\s@<>(),:;"\\]+\.[^\s@<>(),:;"\\]+$/;
const DEFAULT_TO = 'arnavshukla0925@gmail.com';
const DEFAULT_FROM = "Arnav's Portfolio <onboarding@resend.dev>";

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function header(req, name) {
  const value = req.headers?.[name];
  return typeof value === 'string' ? value : '';
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function originAllowed(req, env) {
  const origin = header(req, 'origin');
  const allowed = new Set(['https://arnav-shukla.vercel.app']);
  for (const extra of (env.CONTACT_ALLOWED_ORIGINS || '').split(',')) {
    if (extra.trim()) allowed.add(extra.trim());
  }
  if (env.VERCEL_ENV === 'preview' && env.VERCEL_URL) {
    allowed.add(`https://${env.VERCEL_URL}`);
  }
  if (allowed.has(origin)) return true;
  if (env.VERCEL || env.VERCEL_ENV || env.NODE_ENV === 'production') return false;
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

async function readPayload(req) {
  const length = Number(header(req, 'content-length'));
  if (length > MAX_BODY_BYTES) throw new RequestError(413, 'Your message is too large.');

  let raw = req.body;
  if (raw === undefined) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_BODY_BYTES) throw new RequestError(413, 'Your message is too large.');
      chunks.push(bytes);
    }
    raw = Buffer.concat(chunks);
  }
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      throw new RequestError(413, 'Your message is too large.');
    }
    try { raw = JSON.parse(raw); }
    catch { throw new RequestError(400, 'Please submit a valid contact form.'); }
  } else if (raw && Buffer.byteLength(JSON.stringify(raw)) > MAX_BODY_BYTES) {
    throw new RequestError(413, 'Your message is too large.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RequestError(400, 'Please submit a valid contact form.');
  }
  return raw;
}

function validate(payload) {
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim() : '';
  const message = typeof payload.message === 'string' ? payload.message.replace(/\r\n?/g, '\n').trim() : '';
  const fields = {};
  if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) {
    fields.name = 'Enter your name using 1–100 characters.';
  }
  if (email.length > 254 || !EMAIL.test(email) || /[\x00-\x1f\x7f]/.test(email)) {
    fields.email = 'Enter a valid email address.';
  }
  if (message.length < 10 || message.length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(message)) {
    fields.message = 'Write a message using 10–5,000 characters.';
  }
  return { name, email, message, fields };
}

// This fallback is bounded, but each warm serverless instance has its own quota.
function createMemoryLimiter({ now = Date.now, limit = 5, windowMs = WINDOW_MS, maxEntries = 10000 } = {}) {
  const buckets = new Map();
  return async (key) => {
    const current = now();
    for (const [storedKey, bucket] of buckets) {
      if (bucket.expires <= current) buckets.delete(storedKey);
    }
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= maxEntries) return { allowed: false, retryAfter: 60 };
      bucket = { count: 0, expires: current + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    return { allowed: bucket.count <= limit, retryAfter: Math.max(1, Math.ceil((bucket.expires - current) / 1000)) };
  };
}

function createRedisLimiter(env, fetchImpl) {
  const url = new URL(env.UPSTASH_REDIS_REST_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid limiter configuration');
  }
  // INCR and first-write expiry must be atomic across concurrent function instances.
  const script = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]); end; return {n,redis.call('PTTL',KEYS[1])}";
  return async (key) => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['EVAL', script, '1', `portfolio:contact:${key}`, String(WINDOW_MS)]),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Limiter unavailable');
    const data = await response.json();
    if (data.error || !Array.isArray(data.result) || data.result.length !== 2) {
      throw new Error('Invalid limiter response');
    }
    const [count, ttl] = data.result.map(Number);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isFinite(ttl) || ttl < 0) {
      throw new Error('Invalid limiter response');
    }
    return { allowed: count <= 5, retryAfter: Math.max(1, Math.ceil(ttl / 1000)) };
  };
}

function createContactHandler({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now, logger = console, limiter } = {}) {
  const fallbackLimiter = createMemoryLimiter({ now });
  return async function contact(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(res, 405, { error: 'Please use the contact form to send a message.' });
    }
    if (!originAllowed(req, env)) {
      return send(res, 403, { error: 'Please send your message from the portfolio website.' });
    }
    if (header(req, 'content-type').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return send(res, 415, { error: 'Please submit the contact form as JSON.' });
    }

    let payload;
    try { payload = await readPayload(req); }
    catch (error) {
      return send(res, error.status || 400, { error: error.status ? error.message : 'Please submit a valid contact form.' });
    }
    if (payload.company !== undefined && (typeof payload.company !== 'string' || payload.company.trim())) {
      return send(res, 400, { error: 'Unable to submit this message. Please email me directly.' });
    }
    const { name, email, message, fields } = validate(payload);
    if (Object.keys(fields).length) return send(res, 400, { error: 'Please check the highlighted fields.', fields });
    if (typeof payload.submissionId !== 'string' || !UUID.test(payload.submissionId)) {
      return send(res, 400, { error: 'Please refresh the page and try sending again.' });
    }

    const apiKey = env.RESEND_API_KEY?.trim();
    const to = env.CONTACT_TO_EMAIL?.trim() || DEFAULT_TO;
    const from = env.CONTACT_FROM_EMAIL?.trim() || DEFAULT_FROM;
    if (!apiKey || !EMAIL.test(to) || /[\x00-\x1f\x7f]/.test(to + from) || from.length > 320) {
      return send(res, 503, { error: 'The contact form is temporarily unavailable. Please email me directly.' });
    }

    let rate;
    try {
      // Vercel replaces x-vercel-forwarded-for at its trusted edge. Never trust a
      // caller's x-forwarded-for header, or split quotas by user-supplied email.
      const ip = (env.VERCEL ? header(req, 'x-vercel-forwarded-for').split(',')[0].trim() : '') ||
        req.socket?.remoteAddress || 'unknown';
      const key = digest(ip);
      const hasRedisUrl = Boolean(env.UPSTASH_REDIS_REST_URL);
      const hasRedisToken = Boolean(env.UPSTASH_REDIS_REST_TOKEN);
      if (hasRedisUrl !== hasRedisToken) throw new Error('Incomplete limiter configuration');
      const check = limiter || (hasRedisUrl ? createRedisLimiter(env, fetchImpl) : fallbackLimiter);
      rate = await check(key);
    } catch {
      logger.error?.('contact: rate limiter unavailable');
      return send(res, 503, { error: 'The contact form is temporarily unavailable. Please try again later or email me directly.' });
    }
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfter));
      return send(res, 429, { error: 'Too many messages. Please wait a few minutes before trying again, or email me directly.' });
    }

    try {
      const response = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `portfolio-${digest(JSON.stringify({ name, email, message, submissionId: payload.submissionId }))}`
        },
        body: JSON.stringify({
          from, to: [to], reply_to: email,
          subject: `Portfolio message from ${name}`,
          text: `New message from your portfolio\n\nName: ${name}\nEmail: ${email}\n\n${message}`
        }),
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) {
        logger.error?.(`contact: email provider returned ${response.status}`);
        if (response.status === 429) {
          res.setHeader('Retry-After', '60');
          return send(res, 503, { error: 'Email delivery is busy. Please wait a minute and try again, or email me directly.' });
        }
        return send(res, 502, { error: 'Your message could not be sent. Please try again or email me directly.' });
      }
      const result = await response.json();
      if (!result || typeof result.id !== 'string' || !result.id.trim()) throw new Error('Missing delivery receipt');
      return send(res, 200, { ok: true });
    } catch {
      logger.error?.('contact: email delivery could not be confirmed');
      return send(res, 502, { error: 'We could not confirm your message was sent. Please try again or email me directly.' });
    }
  };
}

module.exports = { createContactHandler, createMemoryLimiter };
