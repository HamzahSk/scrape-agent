#!/usr/bin/env node
/**
 * Probe endpoint submit jawaban Busuu memakai Chromium di GitHub Actions.
 *
 * Mode explore: masuk layar lesson pertama, snapshot DOM, tanpa menjawab.
 * Mode solve: menyelesaikan SATU lesson berikutnya lewat UI (izin user
 * 2026-12-25 agar progress naik), menangkap schema payload submit.
 *
 * Cookie dari env BUSU_COOKIE, tidak pernah dicetak. Output hanya schema
 * teredaksi + teks konten lesson; tanpa uid/email/nama/token.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCookies, redact, safeUrl } from './inspect-web.mjs';

const MODE = process.env.BUSUU_SUBMIT_MODE || 'explore';
const NEVER_VALUE = /(^|_)(id|uid|email|name|token|password|phone|avatar)($|_)/i;

export function schemaOf(value, key = '', depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return { type: 'array', length: value.length, items: value.length ? schemaOf(value[0], key, depth + 1) : null };
  }
  if (typeof value === 'object') {
    if (depth >= 8) return { type: 'object', keys: Object.keys(value).slice(0, 60) };
    return Object.fromEntries(
      Object.entries(value).slice(0, 60).map(([k, v]) => [k, schemaOf(v, k, depth + 1)]),
    );
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return NEVER_VALUE.test(key) ? typeof value : { type: typeof value, value };
  }
  if (typeof value === 'string') {
    if (NEVER_VALUE.test(key)) return `string(${value.length})`;
    return value.length <= 80 ? { type: 'string', value: redact(value) } : `string(${value.length})`;
  }
  return typeof value;
}

function payloadSchema(postData) {
  if (!postData) return null;
  try {
    return schemaOf(JSON.parse(postData));
  } catch {
    try {
      return schemaOf(Object.fromEntries(new URLSearchParams(postData)));
    } catch {
      return `raw(${postData.length})`;
    }
  }
}

async function settle(page, ms = 1800) {
  await page.waitForLoadState('networkidle', { timeout: 12_000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

async function snapshot(page, label) {
  const data = await page.evaluate(() => {
    const text = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    return {
      headings: [...document.querySelectorAll('h1,h2,h3')].filter(visible).map((el) => text(el).slice(0, 160)).filter(Boolean).slice(0, 20),
      buttons: [...document.querySelectorAll('button,[role="button"],a[href]')]
        .filter(visible)
        .map((el) => ({
          text: text(el).slice(0, 120),
          aria: el.getAttribute('aria-label') || '',
          testid: el.getAttribute('data-testid') || '',
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        }))
        .filter((b) => b.text || b.aria)
        .slice(0, 80),
      inputs: [...document.querySelectorAll('input,textarea')].filter(visible).map((el) => ({
        type: el.getAttribute('type') || el.tagName.toLowerCase(),
        name: el.getAttribute('name') || '',
        placeholder: el.getAttribute('placeholder') || '',
        aria: el.getAttribute('aria-label') || '',
      })),
      mainText: text(document.body).slice(0, 4000),
      dialogs: [...document.querySelectorAll('[role="dialog"],dialog')].map((el) => text(el).slice(0, 800)),
      clickables: [...document.querySelectorAll('[data-testid],a[href]')]
        .filter(visible)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute('data-testid') || '',
          text: text(el).slice(0, 100),
          href: el.href || '',
        }))
        .filter((c) => c.text || c.testid)
        .slice(0, 120),
    };
  }).catch(() => ({ headings: [], buttons: [], inputs: [], mainText: '' }));
  return {
    label,
    url: safeUrl(page.url()),
    headings: data.headings.map(redact),
    buttons: data.buttons.map((b) => ({ ...b, text: redact(b.text), aria: redact(b.aria) })),
    inputs: data.inputs,
    dialogs: (data.dialogs || []).map(redact),
    clickables: (data.clickables || []).map((c) => ({ ...c, text: redact(c.text), href: c.href ? safeUrl(c.href) : '' })),
    mainText: redact(data.mainText),
  };
}

async function hideConsent(page) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('#onetrust-consent-sdk,#onetrust-pc-sdk,.onetrust-pc-dark-filter')) el.remove();
  }).catch(() => {});
}

/** Progress + lesson berikutnya dari API, dieksekusi di konteks halaman. */
async function apiState(page) {
  return page.evaluate(async () => {
    const get = async (url) => {
      const r = await fetch(url, { credentials: 'include' });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const me = await get('https://api.busuu.com/users/me');
    const uid = me.body?.data?.uid;
    const lang = me.body?.data?.languages?.learning_default || 'en';
    const progress = await get(`https://api.busuu.com/api/v2/progress/${lang}`);
    const map = progress.body?.progress?.[lang] ?? {};
    const entries = Object.values(map);
    const completedLessons = uid
      ? await get(`https://api.busuu.com/progress/users/${uid}/completed-lessons`)
      : null;
    const pack = await get(`https://api.busuu.com/api/course-pack/course_pack_${lang}_complete`);
    const tmap = pack.body?.data?.translation_map ?? {};
    const tr = (m, k) => (typeof k === 'string' ? m?.[k]?.id?.value || m?.[k]?.en?.value || k : k ?? null);
    const incomplete = [];
    for (const level of pack.body?.data?.course_pack?.structure ?? []) {
      let perLevel = 0;
      for (const objective of level.structure ?? []) {
        const unit = objective.structure?.[0];
        if (unit && map[objective.id]?.status !== 1 && perLevel < 8) {
          perLevel += 1;
          incomplete.push({
            level: level.level,
            objectiveId: objective.id,
            objectiveTitle: tr(tmap, objective.content?.title),
            objectiveTitleEn: tmap?.[objective.content?.title]?.en?.value || null,
            objectiveStatus: map[objective.id]?.status ?? null,
            unitId: unit.id,
            unitType: unit.type ?? null,
            unitStatus: map[unit.id]?.status ?? null,
          });
        }
      }
    }
    // Level aktif dari URL timeline (mis. /dashboard/timeline/a2).
    const currentLevel = (location.pathname.match(/timeline\/([a-z0-9]+)/i) || [])[1]?.toLowerCase();
    let next = null;
    let nextComponent = null;
    for (const item of incomplete.filter((i) => i.level === currentLevel)) {
      if (/speak|conversation|checkpoint|roleplay/i.test(item.unitType || '')) continue;
      const comp = await get(`https://api.busuu.com/api/v2/component/${item.unitId}`);
      const count = (comp.body?.structure ?? []).reduce((sum, a) => sum + (a.structure?.length ?? 0), 0);
      if (count > 0) { next = item; nextComponent = comp; break; }
    }
    if (!next) next = incomplete.find((item) => item.level === currentLevel) || incomplete[0] || null;
    let exercises = [];
    if (next) {
      const comp = nextComponent || await get(`https://api.busuu.com/api/v2/component/${next.unitId}`);
      const resolve = (v) => {
        if (typeof v === 'string') {
          if (v.startsWith('entity_')) {
            const e = comp.body?.entity_map?.[v];
            return e
              ? { entity: v, phrase: tr(comp.body.translation_map, e.phrase), keyphrase: tr(comp.body.translation_map, e.keyphrase) }
              : { entity: v };
          }
          return tr(comp.body?.translation_map, v);
        }
        if (Array.isArray(v)) return v.map(resolve);
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)]));
        return v;
      };
      exercises = (comp.body?.structure ?? []).flatMap((activity) =>
        (activity.structure ?? []).map((ex) => ({
          id: ex.id,
          type: ex.type ?? null,
          content: resolve(ex.content ?? {}),
        })),
      );
      next.unitTitle = tr(comp.body?.translation_map, comp.body?.content?.title);
      next.points = comp.body?.points ?? null;
    }
    let graphqlMe = null;
    try {
      const res = await fetch('https://api.busuu.com/graphql', { method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'query { me { id } }' }) });
      const data = await res.json().catch(() => null);
      graphqlMe = { status: res.status, idType: typeof data?.data?.me?.id, idLength: String(data?.data?.me?.id || '').length, errors: (data?.errors || []).map((e) => String(e.message).slice(0, 80)) };
    } catch (e) { graphqlMe = { error: String(e.message).slice(0, 80) }; }
    return {
      graphqlMe,
      language: lang,
      exercisesDone: me.body?.data?.exercises_done ?? null,
      progressEntries: entries.length,
      progressCompleted: entries.filter((e) => e?.status === 1).length,
      completedLessons: completedLessons
        ? {
            today: completedLessons.body?.lessons_completed_today ?? null,
            totalUnique: completedLessons.body?.total_unique_lessons_completed ?? null,
          }
        : null,
      next,
      incomplete,
      exercises,
    };
  });
}

const NAV_WORDS = /^(mulai|start|lanjut|lanjutkan|continue|periksa|check|cek|selesai|finish|berikutnya|next|kembali|back|tutup|close|lewati|skip|praktik sekarang|practice now|oke|ok|ya|tidak|no|yes)$/i;

function candidateAnswers(exercises) {
  const out = new Set();
  const add = (v) => {
    if (typeof v === 'string' && v.trim().length >= 1 && v.length <= 120) out.add(v.trim());
    else if (v && typeof v === 'object') {
      add(v.phrase); add(v.keyphrase); add(v.text); add(v.value);
    } else if (Array.isArray(v)) v.forEach(add);
  };
  for (const ex of exercises) {
    const c = ex.content ?? {};
    add(c.correctAnswer); add(c.solution); add(c.answer); add(c.phrase);
    for (const field of [c.sentence, c.entity, c.question]) {
      const phrase = typeof field === 'object' ? field?.phrase : field;
      if (typeof phrase === 'string') {
        for (const m of phrase.matchAll(/\[k\]([^[]+)\[\/k\]/g)) add(m[1]);
        add(phrase.replace(/\[\/?k\]/g, ''));
      }
    }
    if (c.answer === true) { add('Benar'); add('True'); add('Ya'); }
    if (c.answer === false) { add('Salah'); add('False'); add('Tidak'); }
  }
  return [...out];
}

async function clickButton(page, predicate) {
  const buttons = page.locator('button,[role="button"]');
  const count = await buttons.count().catch(() => 0);
  for (let i = 0; i < count; i += 1) {
    const el = buttons.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if (await el.isDisabled().catch(() => false)) continue;
    const text = ((await el.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    const aria = (await el.getAttribute('aria-label').catch(() => '')) || '';
    if (predicate(text, aria)) {
      await el.click({ timeout: 6_000 }).catch(() => {});
      await settle(page, 1200);
      return text || aria;
    }
  }
  return null;
}

async function main() {
  const outputDir = process.env.BUSUU_SUBMIT_OUTPUT_DIR || 'busuu-submit-output';
  const cookies = parseCookies(process.env.BUSU_COOKIE, 'https://www.busuu.com/dashboard');
  if (!cookies.length) throw new Error('BUSU_COOKIE kosong');
  console.log(`Mode ${MODE}; cookie dimuat: ${cookies.length} (nilai tidak dicetak)`);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const calls = [];
  const steps = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'id-ID' });
    await context.addCookies(cookies);
    const page = await context.newPage();
    page.on('response', async (response) => {
      const url = response.url();
      if (!/busuu\.com/.test(url)) return;
      const request = response.request();
      if (request.method() === 'GET' && !url.includes('api.busuu.com')) return;
      let schema = null;
      if ((response.headers()['content-type'] || '').includes('json')) {
        const body = await response.json().catch(() => null);
        if (body !== null) schema = schemaOf(body);
      }
      calls.push({
        method: request.method(),
        url: safeUrl(url),
        status: response.status(),
        payload: payloadSchema(request.postData()),
        schema,
      });
    });

    await page.goto('https://www.busuu.com/dashboard', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await settle(page);
    await hideConsent(page);
    const before = await apiState(page);
    steps.push(await snapshot(page, 'dashboard'));
    console.log(`Incomplete: ${JSON.stringify((before.incomplete||[]).slice(0,10).map(i=>[i.level,i.objectiveTitle,i.objectiveStatus]))}`);
    console.log(`Progress sebelum: exercisesDone=${before.exercisesDone} completed=${before.progressCompleted}/${before.progressEntries} next=${before.next?.unitId} (${before.exercises.length} exercise)`);

    // Masuk alur learn: klik judul objective berikutnya di timeline.
    let entered = await clickButton(page, (t) => /^belajar$/i.test(t.trim()));
    if (entered) { await hideConsent(page); steps.push({ ...(await snapshot(page, 'nav-belajar')), clicked: entered }); entered = null; }
    for (const lessonId of [`${before.next?.objectiveId}/${before.next?.unitId}`, before.next?.objectiveId].filter(Boolean)) {
      await page.evaluate((path) => {
        history.pushState({}, '', path);
        dispatchEvent(new PopStateEvent('popstate'));
      }, `/learning/course/start/${lessonId}`).catch(() => {});
      await settle(page);
      await hideConsent(page);
      steps.push({ ...(await snapshot(page, 'direct-lesson-route')), clicked: lessonId });
      const snapText = steps[steps.length - 1]?.mainText || '';
      if (!/404|tidak dapat menemukan/i.test(snapText) && /\/(learning|ads)\//.test(page.url())) { entered = lessonId; break; }
    }
    if (entered) {
      const dismiss = await clickButton(page, (t) => /^(jangan sekarang|not now|nanti saja|lewati|skip)$/i.test(t.trim()));
      if (dismiss) {
        await hideConsent(page);
        steps.push({ ...(await snapshot(page, 'after-dismiss')), clicked: dismiss });
        for (let i = 0; i < 10; i += 1) {
          const cont = await clickButton(page, (t) => /^lanjutkan$/i.test(t.trim()));
          if (cont) {
            steps.push({ ...(await snapshot(page, 'after-ad')), clicked: cont });
            await settle(page, 5000);
            await hideConsent(page);
            steps.push(await snapshot(page, 'lesson-screen'));
            break;
          }
          await page.waitForTimeout(3000);
        }
      }
    }
    const titles = entered ? [] : [before.next?.objectiveTitle, before.next?.objectiveTitleEn].filter(Boolean);
    for (const title of titles) {
      const locator = page.getByText(title, { exact: false }).first();
      if ((await locator.count().catch(() => 0)) > 0) {
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.evaluate((el) => {
          const target = el.closest('[data-testid="lesson_card"],button,a,[role="button"]') || el;
          target.click();
        }).catch(() => {});
        await settle(page, 1200);
        await hideConsent(page);
        steps.push({ ...(await snapshot(page, 'objective-click')), clicked: title });
        entered = await clickButton(page, (t) => /^(mulai|start|lanjutkan|continue|belajar|learn)/i.test(t.trim()));
        if (entered) break;
        if (!/dashboard/.test(page.url())) { entered = title; break; }
      }
    }
    if (!entered) {
      // Tombol node lesson berlabel aria 'animation'; klik beberapa kandidat.
      const animButtons = page.getByRole('button', { name: 'animation' });
      const animTotal = await animButtons.count().catch(() => 0);
      for (let i = 0; i < Math.min(animTotal, 8) && !entered; i += 1) {
        await animButtons.nth(i).scrollIntoViewIfNeeded().catch(() => {});
        await animButtons.nth(i).click({ timeout: 5_000 }).catch(() => {});
        await settle(page, 1500);
        await hideConsent(page);
        steps.push({ ...(await snapshot(page, `anim-${i}`)), clicked: `animation[${i}]` });
        if (!/dashboard\/timeline/.test(page.url())) { entered = `animation[${i}]`; break; }
        entered = await clickButton(page, (t) => /mulai|start|lanjutkan|continue|belajar/i.test(t));
        if (!entered) await page.keyboard.press('Escape').catch(() => {});
      }
      entered = await clickButton(page, (t) => /mulai|start|lanjutkan|continue|belajar/i.test(t));
      if (!entered) {
        // Tombol dialog mungkin bukan <button>: klik elemen teks persis.
        entered = await page.evaluate(() => {
          const els = [...document.querySelectorAll('div,span,a,button')];
          const el = els.find((e) => /^(mulai|start|lanjutkan|continue|mulai belajar|mulai lesson)$/i.test((e.innerText || '').trim()));
          if (!el) return null;
          el.click();
          return (el.innerText || '').trim();
        }).catch(() => null);
        if (entered) await settle(page, 1500);
      }
    }
    await hideConsent(page);
    steps.push({ ...(await snapshot(page, 'learn-entry')), clicked: entered });
    // Tombol mulai di layar intro lesson.
    const started = await clickButton(page, (t) => /^(mulai lesson|start lesson|mulai|start)$/i.test(t.trim()));
    if (started) {
      await hideConsent(page);
      steps.push({ ...(await snapshot(page, 'lesson-start')), clicked: started });
    }

    const actions = [];
    if (MODE === 'solve') {
      const candidates = candidateAnswers(before.exercises);
      const tokenQueue = [];
      for (const ex of before.exercises) {
        if (!['24', 'fill-gap-typing'].includes(ex.type)) continue;
        const phrase = ex.content?.sentence?.phrase || ex.content?.entity?.phrase || '';
        for (const m of String(phrase).matchAll(/\[k\]([^[]+)\[\/k\]/g)) tokenQueue.push({ token: m[1], numbered: ex.type === 'fill-gap-typing' });
      }
      console.log(`Token urutan: ${JSON.stringify(tokenQueue)}`);
      console.log(`Kandidat jawaban dari component: ${candidates.length}`);
      let idleRounds = 0;
      let justAnswered = false;
      for (let round = 0; round < 60 && idleRounds < 3; round += 1) {
        await hideConsent(page);
        const snap = await snapshot(page, `solve-${round}`);
        steps.push(snap);
        const url = page.url();
        if (/dashboard\/timeline/.test(url) && round > 2) { actions.push({ round, action: 'back-at-dashboard' }); break; }

        let acted = null;
        if (justAnswered) {
          acted = await clickButton(page, (t) => /^(lanjutkan|continue|berikutnya|next|selesai|finish|periksa|check)$/i.test(t.trim()));
          if (acted) acted = `nav:${acted}`;
          justAnswered = false;
        }
        const input = page.locator('input[type="text"],textarea').first();
        if ((await input.count().catch(() => 0)) > 0 && (await input.isVisible().catch(() => false))) {
          const typing = before.exercises.filter((e) => e.type === '27a').map((e) => {
            const phrase = e.content?.sentence?.phrase || '';
            return [...String(phrase).matchAll(/\[k\]([^[]+)\[\/k\]/g)].map((m) => m[1]).join(' ');
          }).filter(Boolean);
          const value = typing[0] || candidates.find((c) => c.length <= 30) || '';
          if (value) {
            await input.fill(value).catch(() => {});
            acted = `fill:${value.slice(0, 40)}`;
            await page.waitForTimeout(600);
          }
        }
        if (!acted && tokenQueue.length) {
          const { token, numbered } = tokenQueue[0];
          acted = await clickButton(page, (t) => numbered
            ? new RegExp(`^${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d+$`).test(t.trim())
            : t.trim() === token);
          if (acted) { tokenQueue.shift(); acted = `token:${acted}`; }
        }
        if (!acted) {
          acted = await clickButton(page, (t) => {
            const clean = t.trim();
            if (!clean || NAV_WORDS.test(clean)) return false;
            if (/^(pengaturan|settings|play|pause|close|shift\+k)$/i.test(clean)) return false;
            return candidates.some((c) => c.toLowerCase() === clean.toLowerCase() || clean.toLowerCase().endsWith(` ${c.toLowerCase()}`));
          });
          if (acted) acted = `answer:${acted.slice(0, 60)}`;
        }
        if (!acted) {
          acted = await clickButton(page, (t) => /^(periksa|check|cek jawaban|lanjutkan|lanjut|continue|berikutnya|next|selesai|finish|mulai|start|oke|ok)$/i.test(t.trim()));
          if (acted) acted = `nav:${acted}`;
        }
        if (acted && /^(answer|fill):/.test(acted)) justAnswered = true;
        actions.push({ round, url: safeUrl(url), acted, buttons: snap.buttons.map((b) => b.text).slice(0, 20) });
        console.log(`Round ${round}: ${acted ?? '(tidak ada aksi)'} @ ${safeUrl(url)}`);
        idleRounds = acted ? 0 : idleRounds + 1;
        if (actions.filter((a) => a.url === safeUrl(url) && a.acted === acted).length > 8) break;
        if (!acted) await page.waitForTimeout(1500);
      }
    }

    await page.goto('https://www.busuu.com/dashboard', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await settle(page);
    const after = await apiState(page).catch(() => null);
    if (after) {
      console.log(`Progress sesudah: exercisesDone=${after.exercisesDone} completed=${after.progressCompleted}/${after.progressEntries} next=${after.next?.unitId}`);
    }

    const bundleHints = await page.evaluate(async () => {
      const scripts = [...document.querySelectorAll('script[src]')].map((el) => el.src)
        .filter((src) => src.includes('busuu')).slice(0, 20);
      const found = new Set();
      for (const src of scripts) {
        try {
          const text = await (await fetch(src)).text();
          for (const m of text.matchAll(/["'`](\/(?:api|progress|users|learn|lesson|courses?|dashboard)[A-Za-z0-9/_-]{2,80})["'`]/g)) found.add(m[1]);
          for (const m of text.matchAll(/["'`](https:\/\/api\.busuu\.com\/[A-Za-z0-9/_-]{2,80})["'`]/g)) found.add(m[1]);
        } catch {}
      }
      const contexts = [];
      for (const src of scripts) {
        try {
          const text = await (await fetch(src)).text();
          for (const kw of ['learning_item_details', 'sendExerciseCompletedEvent', '/learning/:type']) {
            let idx = 0; let n = 0;
            while (n < 8 && (idx = text.indexOf(kw, idx)) >= 0) {
              contexts.push(text.slice(Math.max(0, idx - 200), idx + 1100));
              idx += kw.length; n += 1;
            }
          }
        } catch {}
      }
      return { hints: [...found].sort().slice(0, 300), contexts: contexts.slice(0, 60) };
    }).catch(() => []);
    console.log(`Bundle hints: ${(bundleHints.hints || []).join(' ')}`);
    const writes = calls.filter((c) => c.method !== 'GET');
    const report = {
      mode: MODE,
      before: { ...before, exercises: before.exercises },
      after: after ? { ...after, exercises: undefined } : null,
      steps,
      actions,
      bundleHints,
      writeCalls: writes,
      apiCalls: calls.filter((c) => c.url.includes('api.busuu.com')),
    };
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'submit-probe.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Write calls tertangkap: ${writes.length}`);
    for (const call of writes) console.log(`- ${call.method} ${call.url} ${call.status}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`Probe submit gagal: ${error.message}`);
  process.exitCode = 1;
});
