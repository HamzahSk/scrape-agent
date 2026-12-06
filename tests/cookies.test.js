import assert from 'node:assert/strict';
import test from 'node:test';

import { CookieJar, readSetCookie } from '../src/core/cookies.js';

function fakeResponse(setCookies) {
  return {
    headers: {
      getSetCookie: () => setCookies,
      get: (name) => (name === 'set-cookie' ? setCookies[0] ?? null : null),
    },
  };
}

test('CookieJar menangkap beberapa cookie sekaligus', () => {
  const jar = new CookieJar();
  jar.capture(fakeResponse(['session=abc123; Path=/; HttpOnly', 'csrf=xyz; Path=/']));

  assert.equal(jar.size, 2);
  assert.equal(jar.get('session'), 'abc123');
  assert.equal(jar.header(), 'session=abc123; csrf=xyz');
});

test('CookieJar menghapus cookie bertanda value kosong', () => {
  const jar = new CookieJar({ session: 'abc' });
  jar.capture(fakeResponse(['session=; Expires=Thu, 01 Jan 1970 00:00:00 GMT']));
  assert.equal(jar.get('session'), null);
  assert.equal(jar.header(), null);
});

test('readSetCookie fallback ke header tunggal', () => {
  const response = { headers: { get: (name) => (name === 'set-cookie' ? 'a=1; Path=/' : null) } };
  assert.deepEqual(readSetCookie(response), ['a=1; Path=/']);
});

test('readSetCookie aman tanpa headers', () => {
  assert.deepEqual(readSetCookie(undefined), []);
  assert.deepEqual(readSetCookie({}), []);
});

test('CookieJar bisa di-preload dan diekspor', () => {
  const jar = new CookieJar({ a: '1', b: '2' });
  assert.deepEqual(jar.toJSON(), { a: '1', b: '2' });
  jar.set({ c: '3' });
  assert.equal(jar.header(), 'a=1; b=2; c=3');
});
