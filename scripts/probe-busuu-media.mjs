#!/usr/bin/env node
/**
 * Probe read-only field media component Busuu (audio/video/image).
 *
 * Cookie dari env BUSU_COOKIE (repository secret), tidak pernah dicetak.
 * Hanya GET: kurikulum -> beberapa unit berikutnya -> component. Output
 * inventaris skema teredaksi: tipe exercise, key content/entity, dan untuk
 * nilai URL media hanya host + ekstensi (tanpa path/query/token). Tidak
 * menjawab soal, tidak mengubah progress/setting apa pun.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCookies } from './inspect-web.mjs';

const BASE = 'https://api.busuu.com';
const MEDIA_KEY = /audio|video|image|media|sound|voice|url|file|mp3|mp4/i;

const cookieHeader = parseCookies(process.env.BUSU_COOKIE || '', 'https://www.busuu.com/dashboard')
  .map((cookie) => `${cookie.name}=${cookie.value}`)
  .join('; ');
if (!cookieHeader) throw new Error('BUSU_COOKIE kosong');

async function get(pathname) {
  const response = await fetch(`${BASE}${pathname}`, {
    headers: {
      accept: 'application/json',
      cookie: cookieHeader,
      origin: 'https://www.busuu.com',
      referer: 'https://www.busuu.com/dashboard',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
  });
  if (!response.ok) throw new Error(`GET ${pathname} -> HTTP ${response.status}`);
  return response.json();
}

function mediaShape(value) {
  if (typeof value === 'string') {
    try {
      const url = new URL(value);
      const ext = url.pathname.includes('.') ? url.pathname.split('.').at(-1).slice(0, 12) : '';
      return { type: 'url', host: url.hostname, ext };
    } catch {
      return { type: 'string', length: value.length };
    }
  }
  if (Array.isArray(value)) return { type: 'array', length: value.length, item: value.length ? mediaShape(value[0]) : null };
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 20).map(([key, item]) => [key, mediaShape(item)]));
  }
  return { type: typeof value, value: value ?? null };
}

// Inventaris key berbau media di mana pun dalam component (path digeneralisasi).
function collectMedia(value, trail, out) {
  if (Array.isArray(value)) {
    for (const item of value) collectMedia(item, `${trail}[]`, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    const childTrail = trail ? `${trail}.${key}` : key;
    if (MEDIA_KEY.test(key) && item !== null && item !== undefined && item !== '') {
      out[childTrail] ??= mediaShape(item);
    }
    collectMedia(item, childTrail, out);
  }
}

const me = (await get('/users/me'))?.data ?? {};
const language = me.languages?.learning_default || 'en';
const packBody = await get(`/api/course-pack/course_pack_${language}_complete`);
const progress = (await get(`/api/v2/progress/${language}`))?.progress?.[language] ?? {};
const pack = packBody?.data?.course_pack ?? {};

// Unit berikutnya yang belum selesai, beragam tipe, maks 14 component.
const units = [];
const seenTypes = new Set();
for (const level of pack.structure ?? []) {
  for (const objective of level.structure ?? []) {
    const unit = objective.structure?.[0];
    if (!unit?.id || progress[objective.id]?.status === 1) continue;
    const diverse = !seenTypes.has(unit.type);
    if (units.length < 14 && (diverse || units.length < 6)) {
      units.push({ level: level.level, unitType: unit.type ?? null, unitId: unit.id });
      seenTypes.add(unit.type);
    }
  }
}

const report = { language, units: [] };
for (const unit of units) {
  const body = await get(`/api/v2/component/${encodeURIComponent(unit.unitId)}`);
  const media = {};
  collectMedia(body, '', media);
  const entityKeys = new Set();
  for (const entity of Object.values(body.entity_map ?? {})) {
    for (const key of Object.keys(entity ?? {})) entityKeys.add(key);
  }
  const exerciseTypes = {};
  for (const activity of body.structure ?? []) {
    for (const exercise of activity.structure ?? []) {
      const entry = (exerciseTypes[exercise.type] ??= { count: 0, contentKeys: new Set() });
      entry.count += 1;
      for (const key of Object.keys(exercise.content ?? {})) entry.contentKeys.add(key);
    }
  }
  report.units.push({
    level: unit.level,
    unitType: body.type ?? unit.unitType,
    entityKeys: [...entityKeys].sort(),
    exerciseTypes: Object.fromEntries(
      Object.entries(exerciseTypes).map(([type, entry]) => [
        type,
        { count: entry.count, contentKeys: [...entry.contentKeys].sort() },
      ]),
    ),
    media,
  });
}

const outDir = process.env.BUSUU_PROBE_OUTPUT_DIR || 'busuu-media-output';
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'media-schema.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report.units.map((unit) => ({
  level: unit.level,
  unitType: unit.unitType,
  entityKeys: unit.entityKeys,
  exerciseTypes: Object.keys(unit.exerciseTypes),
  mediaPaths: Object.keys(unit.media),
}))));
