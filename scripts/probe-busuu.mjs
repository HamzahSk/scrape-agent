#!/usr/bin/env node
/**
 * Probe read-only endpoint Busuu memakai Chromium di GitHub Actions.
 *
 * Cookie dari env BUSU_COOKIE (repository secret), tidak pernah dicetak.
 * Output hanya skema respons teredaksi: key, tipe, panjang array, dan nilai
 * skalar untuk key yang aman (judul kursus/lesson, level, progress, status).
 * ID pengguna, email, nama, token, dan nilai pribadi lain tidak ditulis.
 *
 * Navigasi hanya membaca: dashboard -> menu kursus (tanpa memilih kursus
 * lain) -> Praktik sekarang / lesson berikutnya. Tidak menjawab soal,
 * tidak mengirim jawaban, tidak mengubah kursus aktif atau setting.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCookies, redact, safeUrl } from './inspect-web.mjs';

const SAFE_VALUE_KEYS =
  /^(title|subtitle|heading|label|level|cefr|language|locale|status|type|kind|code|slug|percent|percentage|progress|score|streak|count|total|completed|xp|points|duration|question|prompt|text|translation|instruction|answer_type|exercise_type|activity_type)$/i;
const NEVER_VALUE_KEYS =
  /(^|_)(id|email|name|first_name|last_name|username|avatar|token|password|phone|address|birth|gender)($|_)/i;

/** Skema ringkas teredaksi dari nilai JSON. */
export function schemaOf(value, key = '', depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      items: value.length ? schemaOf(value[0], key, depth + 1) : null,
    };
  }
  if (typeof value === 'object') {
    if (depth >= 6) return { type: 'object', keys: Object.keys(value).slice(0, 60) };
    const out = {};
    for (const [childKey, child] of Object.entries(value).slice(0, 80)) {
      out[childKey] = schemaOf(child, childKey, depth + 1);
    }
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return NEVER_VALUE_KEYS.test(key) ? typeof value : { type: typeof value, value };
  }
  if (typeof value === 'string') {
    if (NEVER_VALUE_KEYS.test(key)) return 'string';
    if (SAFE_VALUE_KEYS.test(key)) return { type: 'string', value: redact(value).slice(0, 160) };
    if (/^[a-z0-9_-]{1,30}$/i.test(value) && /(type|status|language|level|kind)$/i.test(key)) {
      return { type: 'string', value };
    }
    return `string(${value.length})`;
  }
  return typeof value;
}

function graphqlInfo(postData) {
  if (!postData) return null;
  try {
    const parsed = JSON.parse(postData);
    const operations = Array.isArray(parsed) ? parsed : [parsed];
    return operations.map((op) => ({
      operationName: op.operationName ?? null,
      queryFields: [...String(op.query ?? '').matchAll(/\b(?:query|mutation)\s+(\w+)|\{\s*(\w+)\s*[({]/g)]
        .map((match) => match[1] || match[2])
        .filter(Boolean)
        .slice(0, 20),
      variables: op.variables ? schemaOf(op.variables) : null,
    }));
  } catch {
    return null;
  }
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(2_500);
}

async function pageSnapshot(page, label) {
  const data = await page.evaluate(() => {
    const text = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return {
      headings: [...document.querySelectorAll('h1,h2,h3')]
        .map((el) => text(el).slice(0, 160))
        .filter(Boolean)
        .slice(0, 40),
      buttons: [...document.querySelectorAll('button,[role="button"],a[href]')]
        .map((el) => ({
          text: text(el).slice(0, 100),
          aria: el.getAttribute('aria-label') || '',
          href: el.href || '',
        }))
        .filter((item) => item.text || item.aria)
        .slice(0, 120),
      inputs: [...document.querySelectorAll('input,textarea,select')].map((el) => ({
        type: el.getAttribute('type') || el.tagName.toLowerCase(),
        name: el.getAttribute('name') || '',
        placeholder: el.getAttribute('placeholder') || '',
      })),
    };
  });
  return {
    label,
    url: safeUrl(page.url()),
    title: redact(await page.title()),
    headings: data.headings.map(redact),
    buttons: data.buttons.map((item) => ({
      text: redact(item.text),
      aria: redact(item.aria),
      href: item.href ? safeUrl(item.href) : '',
    })),
    inputs: data.inputs,
  };
}

async function hideConsentOverlay(page) {
  // Hanya menyembunyikan overlay di browser probe, tanpa mengubah consent.
  await page
    .evaluate(() => {
      for (const el of document.querySelectorAll(
        '#onetrust-consent-sdk,#onetrust-pc-sdk,.onetrust-pc-dark-filter',
      )) {
        el.remove();
      }
    })
    .catch(() => {});
}

async function clickByText(page, patterns) {
  for (const pattern of patterns) {
    const locator = page
      .locator('button,[role="button"],a[href]')
      .filter({ hasText: pattern })
      .first();
    if ((await locator.count().catch(() => 0)) > 0) {
      const label = redact((await locator.innerText().catch(() => '')).slice(0, 100));
      await locator.click({ timeout: 8_000 }).catch(() => {});
      await settle(page);
      return label || String(pattern);
    }
  }
  return null;
}

async function main() {
  const outputDir = process.env.BUSUU_PROBE_OUTPUT_DIR || 'busuu-probe-output';
  const cookies = parseCookies(process.env.BUSU_COOKIE, 'https://www.busuu.com/dashboard');
  if (cookies.length === 0) throw new Error('BUSU_COOKIE kosong');
  console.log(`Cookie dimuat: ${cookies.length} (nilai tidak dicetak)`);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const calls = [];
  const steps = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      locale: 'id-ID',
    });
    await context.addCookies(cookies);
    const page = await context.newPage();

    page.on('response', async (response) => {
      const url = response.url();
      if (!url.includes('api.busuu.com')) return;
      const request = response.request();
      let schema = null;
      const contentType = response.headers()['content-type'] || '';
      if (contentType.includes('json')) {
        const body = await response.json().catch(() => null);
        if (body !== null) schema = schemaOf(body);
      }
      calls.push({
        method: request.method(),
        url: safeUrl(url),
        status: response.status(),
        graphql: url.includes('/graphql') ? graphqlInfo(request.postData()) : null,
        schema,
      });
    });

    await page.goto('https://www.busuu.com/dashboard', {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await settle(page);
    await hideConsentOverlay(page);
    steps.push(await pageSnapshot(page, 'dashboard'));

    // Menu kursus: klik pemilih kursus/bahasa bila ada, TANPA memilih kursus lain.
    const courseMenu = await clickByText(page, [/^kursus saya$/i, /^my courses$/i, /^kursus$/i, /^courses$/i]);
    if (courseMenu) {
      await hideConsentOverlay(page);
      steps.push({ ...(await pageSnapshot(page, 'course-menu')), clicked: courseMenu });
      await page.keyboard.press('Escape').catch(() => {});
      await page.goto('https://www.busuu.com/dashboard', { waitUntil: 'domcontentloaded' });
      await settle(page);
      await hideConsentOverlay(page);
    }

    // Masuk lesson berikutnya (read-only: tidak menjawab apa pun).
    const learnClick = await clickByText(page, [
      /praktik sekarang/i,
      /practice now/i,
      /lanjutkan belajar/i,
      /continue learning/i,
      /^mulai$/i,
      /^start$/i,
    ]);
    if (learnClick) {
      await hideConsentOverlay(page);
      steps.push({ ...(await pageSnapshot(page, 'learn-entry')), clicked: learnClick });
      // Bila masih ada tombol mulai lesson, klik sekali untuk memuat konten latihan.
      const startClick = await clickByText(page, [/^mulai lesson/i, /^start lesson/i, /^mulai$/i, /^start$/i]);
      if (startClick) {
        await hideConsentOverlay(page);
        steps.push({ ...(await pageSnapshot(page, 'lesson')), clicked: startClick });
      }
    }

    // Petunjuk route dari bundle JS publik (tanpa cookie).
    const routeHints = await page
      .evaluate(async () => {
        const scripts = [...document.querySelectorAll('script[src]')]
          .map((el) => el.src)
          .filter((src) => src.includes('busuu.com'))
          .slice(0, 12);
        const found = new Set();
        for (const src of scripts) {
          try {
            const text = await (await fetch(src)).text();
            for (const match of text.matchAll(/["'`](\/(?:dashboard|learn|lesson|courses?|profile)[A-Za-z0-9/_-]*)["'`]/g)) {
              found.add(match[1]);
            }
            for (const match of text.matchAll(/["'`](https:\/\/api\.busuu\.com\/[A-Za-z0-9/_-]+)["'`]/g)) {
              found.add(match[1]);
            }
          } catch {}
        }
        return [...found].sort().slice(0, 200);
      })
      .catch(() => []);

    // Dedupe panggilan API berdasarkan method+url+operasi GraphQL.
    const seen = new Map();
    for (const call of calls) {
      const key = `${call.method} ${call.url} ${JSON.stringify(call.graphql?.map((g) => g.operationName))}`;
      if (!seen.has(key)) seen.set(key, call);
    }

    const report = {
      steps,
      apiCalls: [...seen.values()],
      routeHints: routeHints.map((hint) => (hint.startsWith('http') ? safeUrl(hint) : hint)),
    };
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'probe.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Langkah: ${steps.map((step) => `${step.label}=${step.url}`).join(' | ')}`);
    console.log(`Endpoint API unik: ${report.apiCalls.length}`);
    for (const call of report.apiCalls) {
      const ops = call.graphql?.map((g) => g.operationName).filter(Boolean).join(',');
      console.log(`- ${call.method} ${call.url} ${call.status}${ops ? ` [${ops}]` : ''}`);
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`Probe gagal: ${error.message}`);
  process.exitCode = 1;
});
