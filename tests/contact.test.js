const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createContactHandler } = require('../lib/contact');

const origin = 'https://arnav-shukla.vercel.app';
const productionEnv = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  RESEND_API_KEY: 're_test_private_key',
};
const validPayload = {
  name: 'Visitor Example',
  email: 'visitor@example.com',
  message: 'I would like to discuss a software project.',
  company: '',
  submissionId: 'd8b517ae-3e52-4c93-9589-90fa2fd4472e',
};

function makeRequest(body = validPayload, options = {}) {
  const req = options.raw
    ? Readable.from(options.chunks || [JSON.stringify(body)])
    : { body };
  req.method = options.method || 'POST';
  req.headers = {
    'content-type': 'application/json',
    origin,
    'x-vercel-forwarded-for': '203.0.113.5',
    ...options.headers,
  };
  req.socket = { remoteAddress: options.ip || '127.0.0.1' };
  return req;
}

async function invoke(handler, req = makeRequest()) {
  const res = {
    statusCode: 200,
    headers: new Map(),
    setHeader(name, value) { this.headers.set(name.toLowerCase(), String(value)); },
    end(value = '') { this.text = value.toString(); },
  };
  await handler(req, res);
  res.json = res.text ? JSON.parse(res.text) : null;
  return res;
}

function setup(options = {}) {
  const calls = [];
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    calls.push({ url, init });
    return Response.json({ id: 'email_accepted_123' });
  });
  const handler = createContactHandler({
    env: { ...productionEnv, ...options.env },
    fetchImpl,
    logger: { error() {}, warn() {}, info() {} },
    ...(options.now ? { now: options.now } : {}),
  });
  return { handler, calls };
}

test('delivers a normalized plain-text message to the configured owner with a visitor reply address', async () => {
  const { handler, calls } = setup({
    env: { CONTACT_TO_EMAIL: 'owner@example.com', CONTACT_FROM_EMAIL: 'Portfolio <contact@example.com>' },
  });
  const res = await invoke(handler, makeRequest({
    ...validPayload,
    name: '  Zoë O’Connor  ',
    email: ' visitor@example.com ',
    message: '  Hello <script>alert(1)</script>\r\nPlease get in touch.  ',
    to: 'attacker@example.com',
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('authorization'), 'Bearer re_test_private_key');
  const mail = JSON.parse(calls[0].init.body);
  assert.deepEqual([mail.to].flat(), ['owner@example.com']);
  assert.equal(mail.from, 'Portfolio <contact@example.com>');
  assert.equal(mail.reply_to, 'visitor@example.com');
  assert.match(mail.text, /Zoë O’Connor/);
  assert.match(mail.text, /Hello <script>alert\(1\)<\/script>\nPlease get in touch\./);
  assert.equal(mail.html, undefined);
  assert.match(res.headers.get('cache-control'), /no-store/);
});

test('uses the portfolio contact email by default', async () => {
  const { handler, calls } = setup();
  const res = await invoke(handler);
  assert.equal(res.statusCode, 200);
  const mail = JSON.parse(calls[0].init.body);
  assert.deepEqual([mail.to].flat(), ['arnavshukla0925@gmail.com']);
});

test('rejects unsupported methods and advertises POST without calling the provider', async () => {
  for (const method of ['GET', 'PUT', 'OPTIONS']) {
    const { handler, calls } = setup();
    const res = await invoke(handler, makeRequest(validPayload, { method }));
    assert.equal(res.statusCode, 405, method);
    assert.match(res.headers.get('allow'), /POST/);
    assert.equal(calls.length, 0);
  }
});

test('requires JSON to avoid cross-site HTML form submissions', async () => {
  const { handler, calls } = setup();
  const res = await invoke(handler, makeRequest(validPayload, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  }));
  assert.equal(res.statusCode, 415);
  assert.equal(calls.length, 0);
});

test('rejects absent, hostile, null and lookalike production origins', async () => {
  for (const requestOrigin of [undefined, 'null', 'https://evil.example', `${origin}.evil.example`]) {
    const { handler, calls } = setup();
    const res = await invoke(handler, makeRequest(validPayload, { headers: { origin: requestOrigin } }));
    assert.equal(res.statusCode, 403, String(requestOrigin));
    assert.equal(calls.length, 0);
  }
});

test('allows explicitly configured production origins', async () => {
  const { handler } = setup({ env: { CONTACT_ALLOWED_ORIGINS: 'https://portfolio.example,https://www.portfolio.example' } });
  const res = await invoke(handler, makeRequest(validPayload, { headers: { origin: 'https://www.portfolio.example' } }));
  assert.equal(res.statusCode, 200);
});

test('allows only the exact Vercel preview hostname in preview', async () => {
  const { handler, calls } = setup({ env: { VERCEL_ENV: 'preview', VERCEL_URL: 'portfolio-preview.vercel.app' } });
  const allowed = await invoke(handler, makeRequest(validPayload, { headers: { origin: 'https://portfolio-preview.vercel.app' } }));
  const blocked = await invoke(handler, makeRequest(validPayload, { headers: { origin: 'https://other-preview.vercel.app' } }));
  assert.equal(allowed.statusCode, 200);
  assert.equal(blocked.statusCode, 403);
  assert.equal(calls.length, 1);
});

test('permits a localhost development origin outside Vercel', async () => {
  const { handler } = setup({ env: { VERCEL: '', VERCEL_ENV: '' } });
  const res = await invoke(handler, makeRequest(validPayload, { headers: { origin: 'http://localhost:3000' } }));
  assert.equal(res.statusCode, 200);
});

test('rejects invalid or empty fields before sending', async () => {
  const invalidFields = [
    { name: '   ' },
    { name: 'x'.repeat(101) },
    { email: 'not-an-email' },
    { email: 'visitor@example.com\r\nBcc: attacker@example.com' },
    { email: `${'a'.repeat(245)}@example.com` },
    { message: '         ' },
    { message: 'short' },
    { message: 'x'.repeat(5001) },
    { name: ['Visitor'] },
    { email: null },
    { message: { text: 'A malformed message' } },
  ];
  for (const invalid of invalidFields) {
    const { handler, calls } = setup();
    const res = await invoke(handler, makeRequest({ ...validPayload, ...invalid }));
    assert.equal(res.statusCode, 400, JSON.stringify(invalid).slice(0, 120));
    assert.equal(calls.length, 0);
    const field = Object.keys(invalid)[0];
    assert.equal(typeof res.json.fields?.[field], 'string');
  }
});

test('rejects malformed submission IDs and honeypot submissions', async () => {
  for (const invalid of [{ submissionId: 'not-a-uuid' }, { submissionId: '' }, { company: 'spam.example' }]) {
    const { handler, calls } = setup();
    const res = await invoke(handler, makeRequest({ ...validPayload, ...invalid }));
    assert.equal(res.statusCode, 400);
    assert.equal(calls.length, 0);
  }
});

test('parses a streamed JSON body across chunks', async () => {
  const { handler, calls } = setup();
  const encoded = JSON.stringify({ ...validPayload, name: 'विज़िटर' });
  const res = await invoke(handler, makeRequest(undefined, {
    raw: true,
    chunks: [encoded.slice(0, 32), encoded.slice(32)],
  }));
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
});

test('returns a validation error for malformed JSON', async () => {
  const { handler, calls } = setup();
  const res = await invoke(handler, makeRequest(undefined, { raw: true, chunks: ['{"name":'] }));
  assert.equal(res.statusCode, 400);
  assert.equal(calls.length, 0);
});

test('caps both streamed and pre-parsed request body size', async () => {
  for (const raw of [false, true]) {
    const { handler, calls } = setup();
    const res = await invoke(handler, makeRequest({ ...validPayload, message: 'x'.repeat(33000) }, { raw }));
    assert.equal(res.statusCode, 413, `raw=${raw}`);
    assert.equal(calls.length, 0);
  }
});

test('preserves the allowed message length for Unicode content within the body cap', async () => {
  const { handler, calls } = setup();
  const res = await invoke(handler, makeRequest({ ...validPayload, message: '界'.repeat(5000) }));
  assert.equal(res.statusCode, 200);
  assert.match(JSON.parse(calls[0].init.body).text, /界{5000}/);
});

test('does not claim success without the private delivery configuration', async () => {
  const { handler, calls } = setup({ env: { RESEND_API_KEY: '' } });
  const res = await invoke(handler);
  assert.equal(res.statusCode, 503);
  assert.equal(res.json.ok, undefined);
  assert.equal(typeof res.json.error, 'string');
  assert.equal(calls.length, 0);
});

test('reports provider rejection, malformed responses, and network errors without exposing provider secrets', async () => {
  const providerFailures = [
    async () => Response.json({ message: 're_private_secret should not leak' }, { status: 401 }),
    async () => Response.json({ message: 'service unavailable' }, { status: 500 }),
    async () => Response.json({}),
    async () => new Response('<html>Proxy error</html>', { status: 200 }),
    async () => { throw new Error('re_private_secret network error'); },
  ];
  for (const fetchImpl of providerFailures) {
    const { handler } = setup({ fetchImpl });
    const res = await invoke(handler);
    assert.equal(res.statusCode, 502);
    assert.equal(res.json.ok, undefined);
    assert.equal(typeof res.json.error, 'string');
    assert.doesNotMatch(res.text, /re_private_secret|re_test_private_key/);
  }
});

test('reports provider throttling as temporary unavailability', async () => {
  const { handler } = setup({ fetchImpl: async () => Response.json({ message: 'too many requests' }, { status: 429 }) });
  const res = await invoke(handler);
  assert.equal(res.statusCode, 503);
  assert.equal(res.json.ok, undefined);
});

test('reuses the provider idempotency key for an unchanged retry and changes it for edited content', async () => {
  const { handler, calls } = setup();
  await invoke(handler);
  await invoke(handler);
  await invoke(handler, makeRequest({ ...validPayload, message: `${validPayload.message} One more detail.` }));
  const keys = calls.map(({ init }) => new Headers(init.headers).get('idempotency-key'));
  assert.equal(typeof keys[0], 'string');
  assert.ok(keys[0].length > 0);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.ok(keys.every(key => !key.includes(validPayload.email) && !key.includes(validPayload.name)));
});

test('limits repeated attempts per address and permits a fresh window', async () => {
  let currentTime = 1_000_000;
  const { handler, calls } = setup({ now: () => currentTime });
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await invoke(handler)).statusCode, 200);
  }
  const blocked = await invoke(handler);
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal(calls.length, 5);
  currentTime += 600_001;
  assert.equal((await invoke(handler)).statusCode, 200);
});

test('uses separate trusted Vercel client addresses for the limit', async () => {
  const { handler } = setup();
  for (let attempt = 0; attempt < 5; attempt++) await invoke(handler);
  const res = await invoke(handler, makeRequest(validPayload, { headers: { 'x-vercel-forwarded-for': '203.0.113.6' } }));
  assert.equal(res.statusCode, 200);
});

test('ignores untrusted forwarding headers in the local rate limiter', async () => {
  const { handler, calls } = setup({ env: { VERCEL: '', VERCEL_ENV: '' } });
  const results = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    results.push(await invoke(handler, makeRequest(validPayload, {
      headers: {
        origin: 'http://127.0.0.1:3000',
        'x-forwarded-for': `203.0.113.${attempt + 10}`,
        'x-vercel-forwarded-for': `203.0.113.${attempt + 10}`,
      },
    })));
  }
  assert.equal(results[5].statusCode, 429);
  assert.equal(calls.length, 5);
});

test('invalid input does not consume a valid visitor’s rate quota', async () => {
  const { handler, calls } = setup();
  for (let attempt = 0; attempt < 6; attempt++) {
    assert.equal((await invoke(handler, makeRequest({ ...validPayload, email: 'bad' }))).statusCode, 400);
  }
  assert.equal((await invoke(handler)).statusCode, 200);
  assert.equal(calls.length, 1);
});

test('uses the shared Redis limiter atomically before provider delivery', async () => {
  const requests = [];
  let count = 0;
  const fetchImpl = async (url, init) => {
    const requestUrl = String(url);
    requests.push({ url: requestUrl, init });
    if (requestUrl.startsWith('https://redis.example/')) {
      const command = JSON.parse(init.body);
      assert.equal(command[0], 'EVAL');
      assert.equal(command[2], '1');
      assert.match(command[1], /INCR/);
      assert.match(command[1], /PEXPIRE/);
      assert.equal(command[4], '600000');
      count += 1;
      return Response.json({ result: [count, 600000] });
    }
    return Response.json({ id: 'email_shared_limit_123' });
  };
  const { handler } = setup({
    env: {
      UPSTASH_REDIS_REST_URL: 'https://redis.example',
      UPSTASH_REDIS_REST_TOKEN: 'upstash_private_test_token',
    },
    fetchImpl,
  });
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await invoke(handler)).statusCode, 200);
  assert.equal((await invoke(handler)).statusCode, 429);
  assert.equal(requests.length, 11);
  assert.equal(requests.filter(request => new URL(request.url).origin === 'https://redis.example').length, 6);
  assert.equal(requests.filter(request => request.url === 'https://api.resend.com/emails').length, 5);
  const redisHeaders = new Headers(requests[0].init.headers);
  assert.equal(redisHeaders.get('authorization'), 'Bearer upstash_private_test_token');
  assert.doesNotMatch(requests[0].init.body, /203\.0\.113\.5|visitor@example\.com/);
});

test('fails closed if shared limiter configuration or service is unhealthy', async () => {
  for (const options of [
    {
      env: { UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: '' },
      fetchImpl: async () => Response.json({ result: [1, 600000] }),
    },
    {
      env: { UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: 'upstash_private_test_token' },
      fetchImpl: async () => Response.json({ result: null }),
    },
  ]) {
    const { handler, calls } = setup(options);
    const res = await invoke(handler);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json.ok, undefined);
    assert.equal(calls.length, 0);
  }
});
