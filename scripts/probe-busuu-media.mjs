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
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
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

// Periksa format asli satu video Busuu (header, magic bytes, urutan box
// MP4, codec via ffprobe bila ada) — tanpa mencatat URL-nya.
async function probeVideoFormat(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const buffer = Buffer.from(await response.arrayBuffer());
  const boxes = [];
  for (let offset = 0; offset + 8 <= buffer.length && boxes.length < 12;) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (!/^[a-zA-Z0-9 ]{4}$/.test(type) || size < 8) break;
    boxes.push({ type, size });
    offset += size;
  }
  const result = {
    status: response.status,
    contentType: response.headers.get('content-type'),
    contentLength: response.headers.get('content-length'),
    bytes: buffer.length,
    ftypBrand: buffer.toString('ascii', 8, 12),
    boxes,
    codecs: ['avc1', 'hev1', 'hvc1', 'mp4v', 'vp09', 'av01', 'mp4a', 'Opus'].filter((codec) => buffer.includes(codec)),
    fragmented: boxes.some((box) => box.type === 'moof'),
    moovBeforeMdat: boxes.findIndex((box) => box.type === 'moov') < boxes.findIndex((box) => box.type === 'mdat'),
  };
  try {
    const file = path.join(tmpdir(), 'busuu-probe-video.mp4');
    await writeFile(file, buffer);
    const { stdout } = await promisify(execFile)('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt:format=duration,format_name',
      '-of', 'json', file,
    ], { timeout: 30000 });
    result.ffprobe = JSON.parse(stdout);
  } catch (error) {
    result.ffprobeError = String(error?.code || error?.message || error).slice(0, 120);
  }
  return result;
}

const report = { language, units: [], videoFormat: null, videoFormats: [] };
const probedVideoUrls = new Set();
for (const unit of units) {
  const body = await get(`/api/v2/component/${encodeURIComponent(unit.unitId)}`);
  // Semua URL video (entity + content exercise), maks 10, untuk membedakan
  // video frasa kecil vs video episode comprehension yang besar.
  const videoUrls = [];
  const collectVideos = (value, trail) => {
    if (Array.isArray(value)) { for (const item of value) collectVideos(item, trail); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && item.startsWith('https://') && /\.mp4(\?|$)/i.test(item)) {
        videoUrls.push({ trail: `${trail}.${key}`, url: item });
      } else collectVideos(item, `${trail}.${key}`);
    }
  };
  collectVideos(body.entity_map ?? {}, 'entity_map');
  collectVideos(body.structure ?? [], 'structure');
  for (const { trail, url } of videoUrls) {
    if (probedVideoUrls.has(url) || report.videoFormats.length >= 10) continue;
    probedVideoUrls.add(url);
    const format = await probeVideoFormat(url).catch((error) => ({ error: String(error?.message || error).slice(0, 160) }));
    report.videoFormats.push({ trail: trail.replace(/\.[^.]+$/, ''), unitType: body.type ?? unit.unitType, ...format });
  }
  report.videoFormat = report.videoFormats[0] ?? null;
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
