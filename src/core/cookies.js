/**
 * Cookie jar sederhana untuk fetch bawaan Node: menangkap Set-Cookie
 * (termasuk `headers.getSetCookie()`), menyusun header Cookie, dan
 * mendukung penghapusan cookie lewat value kosong.
 */
export class CookieJar {
  constructor(initial = {}) {
    this.store = new Map(Object.entries(initial));
  }

  /**
   * Simpan cookie dari respons fetch.
   * @param {{ headers?: { getSetCookie?: () => string[], get?: (name: string) => string | null } }} response
   */
  capture(response) {
    for (const raw of readSetCookie(response)) {
      const pair = raw.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      if (value) this.store.set(name, value);
      else this.store.delete(name);
    }
    return this;
  }

  /** @param {Record<string, string>} values */
  set(values) {
    for (const [name, value] of Object.entries(values)) this.store.set(name, value);
    return this;
  }

  /** @param {string} name */
  get(name) {
    return this.store.get(name) ?? null;
  }

  get size() {
    return this.store.size;
  }

  /** @returns {Record<string, string>} */
  toJSON() {
    return Object.fromEntries(this.store);
  }

  /** Header `Cookie` siap pakai, atau null bila kosong. */
  header() {
    if (this.store.size === 0) return null;
    return [...this.store].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

/**
 * @param {{ headers?: { getSetCookie?: () => string[], get?: (name: string) => string | null } }} response
 * @returns {string[]}
 */
export function readSetCookie(response) {
  const headers = response?.headers;
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const single = typeof headers.get === 'function' ? headers.get('set-cookie') : null;
  return single ? [single] : [];
}
