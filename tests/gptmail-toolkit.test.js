import assert from 'node:assert/strict';
import test from 'node:test';

import gptmail from '../src/sites/gptmail.js';
import {
  GptMailError,
  GptMailSession,
  createGptMailInbox,
  createGptMailSession,
  extractVerificationCode,
  findVerificationCode,
  gptmailToolkit,
  listGptMailDomains,
  normalizeEmailAddress,
  parseEmailDetail,
  randomLocalPart,
} from '../scrapers/gptmail-toolkit.js';

const DOMAINS_PAYLOAD = {
  success: true,
  data: {
    mx_target: 'email.chatgpt.org.uk',
    complete: true,
    domains: [
      { id: 1, domain_name: 'swiftotter.cyou', is_active: 1, visibility: 'public' },
      { id: 2, domain_name: 'gladevale.bond', is_active: 1, visibility: 'public' },
    ],
    subdomains: [{ domain: 'swiftotter.cyou', wildcard: true, children: ['mail.swiftotter.cyou'], exclusions: [] }],
  },
};

const INBOX_EMPTY = { emails: [], count: 0, cursor: 1730000000, has_more: false, next_cursor: null };

function json(data, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sse(body) {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/**
 * Router fetch palsu. Handler menerima (url, init, callCount).
 */
function makeFetch(handlers, options = {}) {
  const calls = [];
  const counters = new Map();
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const path = new URL(target).pathname;
    const call = { url: target, path, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body };
    calls.push(call);
    const key = `${init.method ?? 'GET'} ${path}`;
    counters.set(key, (counters.get(key) ?? 0) + 1);
    const handler = handlers[key] ?? handlers[path];
    if (!handler) throw new Error(`route tak terduga: ${key}`);
    return handler(call, counters.get(key));
  };
  return { fetchImpl, calls, counters, ...options };
}

const verified = () =>
  json({ success: true, data: { expires_at: Math.floor(Date.now() / 1000) + 3600 } }, {
    headers: { 'set-cookie': 'gm_browser_verified=abc123; Path=/; HttpOnly; Secure' },
  });

const tokenResponse = (email, token = 'token-1') =>
  json({
    success: true,
    data: { email, inbox: INBOX_EMPTY },
    auth: { token, email, expires_at: Math.floor(Date.now() / 1000) + 900 },
  });

test('normalizeEmailAddress memvalidasi nama dan domain', () => {
  assert.equal(normalizeEmailAddress(' Demo.Test@SwiftOtter.CYOU '), 'demo.test@swiftotter.cyou');
  assert.throws(() => normalizeEmailAddress('demo'), /tidak valid/);
  assert.throws(() => normalizeEmailAddress('de mo@x.cyou'), /Nama email/);
  assert.throws(() => normalizeEmailAddress('demo@localhost'), /Domain email/);
  assert.throws(() => normalizeEmailAddress('a@b@c.cyou'), /tidak valid/);
});

test('randomLocalPart dan findVerificationCode', () => {
  assert.match(randomLocalPart(), /^temp[0-9a-f]{8}$/);
  assert.equal(findVerificationCode('Kode Anda: 483920, jangan dibagikan'), '483920');
  assert.equal(findVerificationCode('Your code is AB12CD'), 'AB12CD');
  assert.equal(extractVerificationCode(''), null);
});

test('parseEmailDetail menormalkan teks, html, lampiran, dan kode', () => {
  const detail = parseEmailDetail({
    id: 'm1',
    subject: 'Your verification code',
    from_address: 'no-reply@example.com',
    timestamp: 1730000001,
    content: 'Gunakan kode 123456 untuk masuk.',
    html_content: '<p>123456</p>',
    has_html: 1,
    headers: { from: 'no-reply@example.com' },
    attachments: [{ id: 'a1', filename: 'invoice.pdf', size: 12, download_url: 'https://mail.chatgpt.org.uk/a/1' }],
  });
  assert.equal(detail.id, 'm1');
  assert.equal(detail.text, 'Gunakan kode 123456 untuk masuk.');
  assert.equal(detail.html, '<p>123456</p>');
  assert.equal(detail.has_html, true);
  assert.equal(detail.headers.from, 'no-reply@example.com');
  assert.equal(detail.attachments.length, 1);
  assert.equal(detail.attachment_count, 1);
  assert.equal(detail.verification_code, '123456');
});

test('listDomains membaca katalog publik, subdomain, dan MX target', async () => {
  const { fetchImpl, calls } = makeFetch({
    'GET /api/domains/public': () => json(DOMAINS_PAYLOAD),
  });
  const catalog = await createGptMailSession({ fetchImpl }).listDomains({ bootstrap: true });

  assert.deepEqual(catalog.domains.map((item) => item.domain), ['swiftotter.cyou', 'gladevale.bond']);
  assert.equal(catalog.mx_target, 'email.chatgpt.org.uk');
  assert.equal(catalog.subdomains[0].wildcard, true);
  assert.match(calls[0].url, /view=bootstrap/);
});

test('createInbox memakai nama + domain kustom dan mengirim header same-origin', async () => {
  const { fetchImpl, calls } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
  });

  const envelope = await createGptMailInbox({ name: 'Demo.Test', domain: 'SwiftOtter.CYOU', fetchImpl });
  assert.equal(envelope.success, true);
  assert.equal(envelope.source, 'gptmail');
  assert.equal(envelope.result.email, 'demo.test@swiftotter.cyou');
  assert.equal(envelope.result.name, 'demo.test');
  assert.equal(envelope.result.domain, 'swiftotter.cyou');
  assert.equal(envelope.result.auth.token, 'token-1');
  assert.equal(envelope.result.inbox.count, 0);

  const verifyCall = calls.find((call) => call.path === '/api/browser-verification');
  assert.equal(verifyCall.headers.origin, 'https://mail.chatgpt.org.uk');
  assert.equal(verifyCall.headers['sec-fetch-site'], 'same-origin');
  assert.equal(verifyCall.headers.referer, 'https://mail.chatgpt.org.uk/');

  const tokenCall = calls.find((call) => call.path === '/api/inbox-token');
  assert.deepEqual(JSON.parse(tokenCall.body), { email: 'demo.test@swiftotter.cyou', include_emails: true });
  assert.equal(tokenCall.headers.cookie, 'gm_browser_verified=abc123');
});

test('createInbox memilih domain acak dari katalog bila domain tidak diberikan', async () => {
  const { fetchImpl, calls } = makeFetch({
    'GET /api/domains/public': () => json(DOMAINS_PAYLOAD),
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
  });

  const envelope = await createGptMailInbox({ fetchImpl });
  const domain = envelope.result.email.split('@')[1];
  assert.ok(['swiftotter.cyou', 'gladevale.bond'].includes(domain));
  assert.ok(calls.some((call) => call.path === '/api/domains/public'));
});

test('createInbox memakai /api/generate-email saat API key tersedia', async () => {
  const { fetchImpl, calls } = makeFetch({
    'POST /api/generate-email': () => json({ success: true, data: { email: 'demo@mail.swiftotter.cyou' } }),
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
  });

  const envelope = await createGptMailInbox({
    name: 'demo',
    domain: 'swiftotter.cyou',
    subdomain: 'mail',
    apiKey: 'sk-test',
    fetchImpl,
  });
  assert.equal(envelope.result.email, 'demo@mail.swiftotter.cyou');

  const generate = calls.find((call) => call.path === '/api/generate-email');
  assert.equal(generate.headers['x-api-key'], 'sk-test');
  assert.deepEqual(JSON.parse(generate.body), { prefix: 'demo', domain: 'mail.swiftotter.cyou' });
});

test('openInbox mengulang setelah 428 browser verification', async () => {
  const { fetchImpl, counters } = makeFetch({
    'POST /api/inbox-token': (call, attempt) =>
      attempt === 1
        ? json({ success: false, error: 'Browser verification required', data: { code: 'browser_verification_required' } }, { status: 428 })
        : tokenResponse(JSON.parse(call.body).email),
    'POST /api/browser-verification': verified,
  });

  const envelope = await createGptMailInbox({ address: 'demo@swiftotter.cyou', fetchImpl });
  assert.equal(envelope.result.auth.token, 'token-1');
  assert.equal(counters.get('POST /api/inbox-token'), 2);
  assert.equal(counters.get('POST /api/browser-verification'), 1);
});

test('listEmails mengirim x-inbox-token dan memperbarui token saat mailbox access denied', async () => {
  const { fetchImpl, calls } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call, attempt) => tokenResponse(JSON.parse(call.body).email, `token-${attempt}`),
    'GET /api/emails': (call) => {
      if (call.headers['x-inbox-token'] === 'token-1') {
        return json({ success: false, error: 'Mailbox access denied' }, { status: 403 });
      }
      return json({
        success: true,
        data: {
          emails: [{ id: 'm1', subject: 'Halo', from_address: 'a@b.c' }],
          count: 1,
          cursor: 1730000002,
          has_more: false,
          next_cursor: null,
        },
      });
    },
  });

  const session = createGptMailSession({ fetchImpl });
  const inbox = await session.listEmails({ email: 'demo@swiftotter.cyou' });

  assert.equal(inbox.emails.length, 1);
  assert.equal(inbox.cursor, 1730000002);
  const emailCalls = calls.filter((call) => call.path === '/api/emails');
  assert.equal(emailCalls.length, 2);
  assert.equal(emailCalls[0].headers['x-inbox-token'], 'token-1');
  assert.equal(emailCalls[1].headers['x-inbox-token'], 'token-2');
  assert.match(emailCalls[0].url, /email=demo%40swiftotter\.cyou/);
});

test('streamInbox mem-parse SSE connected/new_email/stream_complete', async () => {
  const frames = [
    'data: {"type":"connected","email":"demo@swiftotter.cyou","emails":[],"cursor":1730000001}\n\n',
    'data: {"type":"new_email","email":{"id":"m9","subject":"Kode 555111","from_address":"no-reply@site.test"},"cursor":1730000009}\n\n',
    'data: {"type":"stream_complete","cursor":1730000009}\n\n',
  ].join('');

  const { fetchImpl, calls } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
    'GET /api/emails/stream': () => sse(frames),
  });

  const events = [];
  for await (const event of createGptMailSession({ fetchImpl }).streamInbox({
    email: 'demo@swiftotter.cyou',
    reconnect: false,
  })) {
    events.push(event);
  }

  assert.deepEqual(events.map((event) => event.type), ['open', 'connected', 'new_email', 'stream_complete']);
  assert.equal(events[2].email.subject, 'Kode 555111');
  assert.equal(events[2].cursor, 1730000009);

  const streamCall = calls.find((call) => call.path === '/api/emails/stream');
  assert.equal(streamCall.headers['x-inbox-token'], 'token-1');
  assert.equal(streamCall.headers.accept, 'text/event-stream');
});

test('streamInbox berhenti setelah maxEvents', async () => {
  const frames = [
    'data: {"type":"connected","emails":[],"cursor":1}\n\n',
    'data: {"type":"new_email","email":{"id":"m1"},"cursor":2}\n\n',
    'data: {"type":"new_email","email":{"id":"m2"},"cursor":3}\n\n',
  ].join('');
  const { fetchImpl } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
    'GET /api/emails/stream': () => sse(frames),
  });

  const events = [];
  for await (const event of createGptMailSession({ fetchImpl }).streamInbox({
    email: 'demo@swiftotter.cyou',
    reconnect: false,
    maxEvents: 2,
  })) {
    events.push(event);
  }
  assert.deepEqual(events.map((event) => event.type), ['open', 'connected', 'new_email']);
  assert.equal(events[2].email.id, 'm1');
});

test('clearInbox mengulang selama has_more benar', async () => {
  const { fetchImpl, counters } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
    'DELETE /api/emails/clear': (_call, attempt) =>
      json({ success: true, data: { count: 2, has_more: attempt < 3 } }),
  });

  const result = await createGptMailSession({ fetchImpl }).clearInbox({ email: 'demo@swiftotter.cyou' });
  assert.equal(result.complete, true);
  assert.equal(result.removed, 6);
  assert.equal(counters.get('DELETE /api/emails/clear'), 3);
});

test('getEmail membaca detail dan deleteEmail memakai metode DELETE', async () => {
  const { fetchImpl, calls } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
    'GET /api/email/m1': () =>
      json({
        success: true,
        data: { id: 'm1', subject: 'Masuk', from_address: 'x@y.z', html_content: '<b>123456</b>' },
      }),
    'DELETE /api/email/m2': () => json({ success: true, data: { deleted: true } }),
  });

  const session = createGptMailSession({ fetchImpl, email: 'demo@swiftotter.cyou' });
  const email = await session.getEmail('m1');
  assert.equal(email.verification_code, '123456');

  const deleted = await session.deleteEmail('m2');
  assert.equal(deleted.deleted, true);
  assert.equal(calls.find((call) => call.path === '/api/email/m2').method, 'DELETE');
});

test('waitForEmail mengembalikan email baru tanpa menunggu timeout', async () => {
  let polls = 0;
  const { fetchImpl } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
    'GET /api/emails': () => {
      polls += 1;
      return json({
        success: true,
        data: {
          emails: polls > 1 ? [{ id: 'm5', subject: 'Kode 777888', from_address: 'noreply@test.tld' }] : [],
          count: polls > 1 ? 1 : 0,
          cursor: 1,
          has_more: false,
        },
      });
    },
  });

  const session = createGptMailSession({ fetchImpl });
  const email = await session.waitForEmail({
    email: 'demo@swiftotter.cyou',
    pollIntervalMs: 1,
    timeoutMs: 5_000,
  });
  assert.equal(email.subject, 'Kode 777888');
});

test('request menerjemahkan balasan HTML/Cloudflare menjadi error yang jelas', async () => {
  const { fetchImpl } = makeFetch({
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': () => new Response('<html>Just a moment...</html>', { status: 403 }),
  });

  await assert.rejects(
    () => createGptMailInbox({ address: 'demo@swiftotter.cyou', fetchImpl }),
    (error) => error instanceof GptMailError && error.code === 'GPTMAIL_FORBIDDEN' && error.status === 403,
  );
});

test('adapter gptmail memilih aksi dan memvalidasi input', async () => {
  const domainsFetch = makeFetch({ 'GET /api/domains/public': () => json(DOMAINS_PAYLOAD) });
  const domains = await gptmail.run({ options: { action: 'domains' }, fetchImpl: domainsFetch.fetchImpl });
  assert.equal(domains.source, 'gptmail');
  assert.equal(domains.result.domains.length, 2);

  await assert.rejects(
    () => gptmail.run({ options: { action: 'read' } }),
    /--id/,
  );
  await assert.rejects(
    () => gptmail.run({ options: { action: 'nope' } }),
    /--action/,
  );
});

test('gptmailToolkit default membuat inbox acak dari katalog', async () => {
  const { fetchImpl } = makeFetch({
    'GET /api/domains/public': () => json(DOMAINS_PAYLOAD),
    'POST /api/browser-verification': verified,
    'POST /api/inbox-token': (call) => tokenResponse(JSON.parse(call.body).email),
  });

  const envelope = await gptmailToolkit({ fetchImpl });
  assert.equal(envelope.success, true);
  assert.match(envelope.result.email, /^temp[0-9a-f]{8}@(swiftotter\.cyou|gladevale\.bond)$/);

  const domains = await listGptMailDomains({ fetchImpl });
  assert.equal(domains.result.mx_target, 'email.chatgpt.org.uk');
});

test('GptMailSession menolak baseUrl non-HTTPS dan timeout tidak valid', () => {
  assert.throws(() => new GptMailSession({ baseUrl: 'http://mail.chatgpt.org.uk' }), /HTTPS/);
  assert.throws(() => new GptMailSession({ fetchImpl: async () => null, timeoutMs: -1 }), /timeoutMs/);
});
