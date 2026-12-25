import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCookies, redact, safeUrl } from '../scripts/inspect-web.mjs';

const URL_BUSUU = 'https://www.busuu.com/dashboard';

test('parseCookies menerima header cookie string', () => {
  const cookies = parseCookies('session=abc123; lang=id', URL_BUSUU);
  assert.equal(cookies.length, 2);
  assert.deepEqual(cookies[0], {
    name: 'session',
    value: 'abc123',
    domain: '.busuu.com',
    path: '/',
    expires: -1,
    httpOnly: false,
    secure: true,
  });
});

test('parseCookies menerima JSON Cookie-Editor', () => {
  const raw = JSON.stringify([
    {
      name: 'session',
      value: 'abc',
      domain: '.busuu.com',
      path: '/',
      expirationDate: 1893456000,
      httpOnly: true,
      secure: true,
      sameSite: 'no_restriction',
    },
  ]);
  const [cookie] = parseCookies(raw, URL_BUSUU);
  assert.equal(cookie.expires, 1893456000);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, 'None');
});

test('parseCookies menerima Playwright storageState', () => {
  const raw = JSON.stringify({
    cookies: [{ name: 'a', value: '1', domain: 'www.busuu.com', path: '/', expires: -1 }],
    origins: [],
  });
  assert.equal(parseCookies(raw, URL_BUSUU).length, 1);
});

test('parseCookies kosong mengembalikan array kosong', () => {
  assert.deepEqual(parseCookies('', URL_BUSUU), []);
  assert.deepEqual(parseCookies(undefined, URL_BUSUU), []);
});

test('redact menyembunyikan email dan token panjang', () => {
  assert.equal(redact('halo user@example.com'), 'halo [email]');
  assert.equal(redact(`token ${'a'.repeat(40)} selesai`), 'token [token] selesai');
});

test('safeUrl membuang query string', () => {
  assert.equal(
    safeUrl('https://www.busuu.com/api/me?token=rahasia'),
    'https://www.busuu.com/api/me',
  );
});

test('safeUrl meredaksi ID pengguna di path', () => {
  assert.equal(
    safeUrl('https://api.busuu.com/progress/users/123456789/stats'),
    'https://api.busuu.com/progress/users/[id]/stats',
  );
  assert.equal(
    safeUrl('https://api.busuu.com/programmes/users/11111111-2222-3333-4444-555555555555'),
    'https://api.busuu.com/programmes/users/[id]',
  );
});
