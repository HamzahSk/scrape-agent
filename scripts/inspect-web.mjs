#!/usr/bin/env node
/**
 * Inspect halaman web login-required memakai Chromium (Playwright).
 *
 * Cookie dibaca dari env INSPECT_COOKIE (header "a=1; b=2", JSON array
 * Cookie-Editor, atau Playwright storageState) — di GitHub Actions env ini
 * diisi dari repository secret, tidak pernah dicetak ke log.
 *
 * Output: ringkasan struktur halaman (judul, heading, link, tombol, form,
 * request network) yang sudah diredaksi. Screenshot hanya bila
 * INSPECT_SCREENSHOT=1, karena halaman dashboard berisi data pribadi dan
 * artifact repo publik bisa diunduh orang lain.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SAME_SITE = { no_restriction: 'None', lax: 'Lax', strict: 'Strict', none: 'None' };

/** Redaksi email dan token panjang dari teks yang akan ditulis ke output. */
export function redact(text) {
  return String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token]')
    .trim();
}

/** Buang query string dan ID pengguna dari URL network log. */
export function safeUrl(raw) {
  try {
    const url = new URL(raw);
    const pathname = url.pathname
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        '[id]',
      )
      .replace(/\/\d{6,}(?=\/|$)/g, '/[id]');
    return `${url.origin}${pathname}`;
  } catch {
    return redact(raw);
  }
}

function normalizeCookie(cookie, fallbackDomain) {
  const sameSite = SAME_SITE[String(cookie.sameSite ?? '').toLowerCase()];
  const expires = Number(cookie.expires ?? cookie.expirationDate ?? -1);
  return {
    name: cookie.name,
    value: String(cookie.value ?? ''),
    domain: cookie.domain || fallbackDomain,
    path: cookie.path || '/',
    expires: Number.isFinite(expires) && expires > 0 ? expires : -1,
    httpOnly: Boolean(cookie.httpOnly),
    secure: cookie.secure !== false,
    ...(sameSite ? { sameSite } : {}),
  };
}

/**
 * Parse cookie dari tiga format: header string, JSON array Cookie-Editor,
 * atau Playwright storageState ({ cookies: [...] }).
 */
export function parseCookies(raw, targetUrl) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const host = new URL(targetUrl).hostname;
  const fallbackDomain = host.startsWith('www.') ? `.${host.slice(4)}` : host;

  if (text.startsWith('{') || text.startsWith('[')) {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.cookies;
    if (!Array.isArray(list)) throw new Error('JSON cookie tidak berisi array cookies');
    return list
      .filter((cookie) => cookie?.name)
      .map((cookie) => normalizeCookie(cookie, fallbackDomain));
  }

  return text
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.includes('='))
    .map((part) => {
      const eq = part.indexOf('=');
      return normalizeCookie(
        { name: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() },
        fallbackDomain,
      );
    })
    .filter((cookie) => cookie.name);
}

async function inspect() {
  const targetUrl = process.env.INSPECT_URL || 'https://www.busuu.com/dashboard';
  const outputDir = process.env.INSPECT_OUTPUT_DIR || 'inspect-output';
  const cookies = parseCookies(process.env.INSPECT_COOKIE, targetUrl);
  if (cookies.length === 0) {
    throw new Error('INSPECT_COOKIE kosong — isi repository secret dulu');
  }
  console.log(`Cookie dimuat: ${cookies.length} (nilai tidak dicetak)`);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const network = [];
  const consoleErrors = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      locale: 'id-ID',
    });
    await context.addCookies(cookies);
    const page = await context.newPage();
    page.on('response', (response) => {
      const request = response.request();
      network.push({
        method: request.method(),
        url: safeUrl(response.url()),
        status: response.status(),
        type: request.resourceType(),
      });
    });
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(redact(message.text()).slice(0, 300));
    });

    const response = await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(3_000);

    const structure = await page.evaluate(() => {
      const text = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      return {
        headings: [...document.querySelectorAll('h1,h2,h3')]
          .map((el) => ({ tag: el.tagName.toLowerCase(), text: text(el).slice(0, 200) }))
          .filter((item) => item.text)
          .slice(0, 50),
        links: [...document.querySelectorAll('a[href]')]
          .map((el) => ({ text: text(el).slice(0, 120), href: el.href }))
          .filter((item) => item.href.startsWith('http'))
          .slice(0, 150),
        buttons: [...document.querySelectorAll('button,[role="button"]')]
          .map((el) => text(el).slice(0, 120))
          .filter(Boolean)
          .slice(0, 80),
        inputs: [...document.querySelectorAll('input,select,textarea')].map((el) => ({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          name: el.getAttribute('name') || '',
          placeholder: el.getAttribute('placeholder') || '',
        })),
        forms: [...document.querySelectorAll('form')].map((el) => ({
          action: el.action,
          method: el.method,
        })),
      };
    });

    const summary = {
      targetUrl,
      finalUrl: safeUrl(page.url()),
      httpStatus: response?.status() ?? null,
      title: redact(await page.title()),
      cookieCount: cookies.length,
      headings: structure.headings.map((item) => ({ ...item, text: redact(item.text) })),
      links: structure.links.map((item) => ({
        text: redact(item.text),
        href: safeUrl(item.href),
      })),
      buttons: structure.buttons.map(redact),
      inputs: structure.inputs,
      forms: structure.forms.map((form) => ({ ...form, action: safeUrl(form.action) })),
      network: network.slice(0, 300),
      consoleErrors: consoleErrors.slice(0, 50),
    };

    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    if (process.env.INSPECT_SCREENSHOT === '1') {
      await page.screenshot({ path: path.join(outputDir, 'page.png'), fullPage: true });
    }

    console.log(`Final URL : ${summary.finalUrl}`);
    console.log(`Status    : ${summary.httpStatus}`);
    console.log(`Title     : ${summary.title}`);
    console.log(
      `Struktur  : ${summary.headings.length} heading, ${summary.links.length} link, ` +
        `${summary.buttons.length} tombol, ${summary.inputs.length} input, ` +
        `${summary.network.length} request network`,
    );
    const looksLoggedOut = /login|sign[- ]?in|masuk/i.test(
      `${summary.finalUrl} ${summary.title}`,
    );
    console.log(
      looksLoggedOut
        ? 'PERINGATAN: halaman terlihat seperti halaman login — cookie mungkin kedaluwarsa/ditolak.'
        : 'Halaman tidak terlihat seperti halaman login.',
    );
  } finally {
    await browser.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspect().catch((error) => {
    console.error(`Inspect gagal: ${error.message}`);
    process.exitCode = 1;
  });
}
