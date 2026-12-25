#!/usr/bin/env node
/**
 * CLI scrape-agent
 *
 *   node src/index.js --list
 *   node src/index.js example-com
 *   node src/index.js youtube-toolkit --input "https://youtu.be/xxxx" --quality 720
 *   node src/index.js youtube-toolkit --input "https://youtu.be/xxxx" --download out/video.mp4
 *   node src/index.js snaptik --input "https://vt.tiktok.com/xxxx" --format video --download out/video.mp4
 *   node src/index.js snaptik --input "https://vt.tiktok.com/xxxx" --audio --download out/audio.mp3
 *   node src/index.js chatgpt --input "Halo, jelaskan singkat Node.js"
 *   node src/index.js chatgpt --input "Halo" --model auto --stream
 *   node src/index.js chatgpt-web --cookie-file data/chatgpt-cookies.txt --input "Halo" --json
 *   node src/index.js chatgpt-web --cookie-file data/chatgpt-cookies.txt --action image --input "kucing oranye" --image-out out/kucing.png
 *   node src/index.js scribd --input "nodejs" --limit 5
 *   node src/index.js scribd --input "https://www.scribd.com/document/123/Judul" --json
 *   node src/index.js gptmail --name demo --domain swiftotter.cyou
 *   node src/index.js gptmail --action stream --input "demo@swiftotter.cyou" --duration 60000
 *   BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action dashboard --json
 *   BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action lesson --json
 *   node src/index.js --all --json --out out/hasil.json
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { loadScrapers, findScraper } from './core/registry.js';
import { fetchTarget } from './core/fetcher.js';
import { scrapeFailure } from './core/result.js';
import * as browser from './core/browser.js';
import * as adb from './core/adb.js';

const HELP = `scrape-agent — toolkit scraping website & aplikasi Android

Pemakaian:
  node src/index.js --list                     Tampilkan semua scraper
  node src/index.js <nama> [opsi]              Jalankan satu scraper
  node src/index.js --all [opsi]               Jalankan semua scraper

Opsi:
  -j, --json              Cetak hasil sebagai JSON
  -o, --out <file>        Simpan hasil ke file (JSON)
  -i, --input <value>     Input scraper (URL target, kata kunci, dsb.)
      --quality <q>       Kualitas media untuk scraper yang mendukung
      --format <format>   Format media SnapTik: auto, video, audio, no_watermark_hd, dll.
      --audio             Pintasan untuk --format audio
      --download <file>   Unduh berkas hasil ke path ini
      --timeout <ms>      Timeout request, default 30000
      --stream-timeout <ms> Timeout stream ChatGPT, default 180000
      --model <slug>      Model ChatGPT, default auto
      --stream            Tampilkan delta streaming ke stderr
      --cookie <header>   Cookie sesi chatgpt.com ("a=1; b=2") untuk chatgpt-web
      --cookie-file <f>   File cookie Netscape untuk chatgpt-web (env CHATGPT_COOKIE_FILE)
      --save-cookies      Tulis balik cookie hasil rotasi ke --cookie-file (default aktif)
      --session-file <f>  Simpan/lanjutkan conversation_id chatgpt-web antar proses
      --conversation <id> Lanjutkan percakapan chatgpt-web dengan id ini
      --file <paths>      Lampiran chatgpt-web, pisahkan dengan koma
      --image-out <f>     Simpan gambar hasil aksi image/edit-image chatgpt-web
      --action <mode>     Aksi: Scribd (search, read, metadata, download) atau
                          chatgpt-web (chat, me, models, conversations, read, upload, image, edit-image)
      --limit <n>         Jumlah hasil pencarian, default 10
      --episode <n>       Nomor episode Melolo untuk --action stream/download
      --signed-headers <json> Header tanda tangan Melolo (x-argus, x-gorgon, ...)
      --model-file <file> Payload video_model Melolo yang sudah diambil (JSON)
      --page <n>          Halaman hasil pencarian Scribd
      --preview-chars <n> Batas karakter preview dokumen Scribd
      --name <prefix>     Nama/prefix email GPTMail, mis. demo atau demo.test
      --domain <domain>   Domain email GPTMail (publik atau domain sendiri)
      --subdomain <label> Label subdomain GPTMail, dipakai bersama --domain
      --id <email-id>     ID email GPTMail untuk aksi read/delete
      --api-key <key>     API key GPTMail (opsional, env GPTMAIL_API_KEY)
      --duration <ms>     Durasi stream inbox GPTMail, default 60000
      --max-events <n>    Berhenti stream GPTMail setelah N event
      --stream-idle <ms>  Batas idle stream GPTMail, default 90000
      --serial <id>       Serial adb untuk scraper android
      --language <kode>   Bahasa Busuu, mis. en (default bahasa aktif akun)
      --course <pack-id>  ID course pack Busuu, mis. course_pack_en_complete
      --level <level>     Level kurikulum Busuu: a1, a2, b1, b2, c1
      --unit <unit-id>    ID unit lesson Busuu untuk --action lesson
      --answers           Sertakan correctAnswer pada lesson Busuu (default tidak)
  -h, --help              Tampilkan bantuan ini
`;

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      list: { type: 'boolean', short: 'l', default: false },
      all: { type: 'boolean', short: 'a', default: false },
      json: { type: 'boolean', short: 'j', default: false },
      out: { type: 'string', short: 'o' },
      input: { type: 'string', short: 'i' },
      quality: { type: 'string' },
      format: { type: 'string' },
      audio: { type: 'boolean', default: false },
      download: { type: 'string' },
      timeout: { type: 'string' },
      'stream-timeout': { type: 'string' },
      model: { type: 'string' },
      stream: { type: 'boolean', default: false },
      action: { type: 'string' },
      limit: { type: 'string' },
      page: { type: 'string' },
      'preview-chars': { type: 'string' },
      name: { type: 'string' },
      domain: { type: 'string' },
      subdomain: { type: 'string' },
      id: { type: 'string' },
      'api-key': { type: 'string' },
      duration: { type: 'string' },
      'max-events': { type: 'string' },
      'stream-idle': { type: 'string' },
      cookie: { type: 'string' },
      'cookie-file': { type: 'string' },
      'save-cookies': { type: 'boolean', default: true },
      'session-file': { type: 'string' },
      conversation: { type: 'string' },
      file: { type: 'string' },
      'image-out': { type: 'string' },
      'access-token': { type: 'string' },
      'web-search': { type: 'boolean', default: false },
      episode: { type: 'string' },
      'signed-headers': { type: 'string' },
      'model-file': { type: 'string' },
      'download-timeout': { type: 'string' },
      'max-download-bytes': { type: 'string' },
      serial: { type: 'string' },
      language: { type: 'string' },
      course: { type: 'string' },
      level: { type: 'string' },
      unit: { type: 'string' },
      answers: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help || (positionals.length === 0 && !values.all && !values.list)) {
    process.stdout.write(HELP);
    return 0;
  }

  const scrapers = await loadScrapers();

  if (values.list) {
    if (scrapers.length === 0) {
      process.stdout.write('Belum ada scraper di src/sites/\n');
      return 0;
    }
    for (const scraper of scrapers) {
      process.stdout.write(`${scraper.name.padEnd(24)} ${scraper.kind.padEnd(8)} ${scraper.target}\n`);
    }
    return 0;
  }

  const selected = values.all
    ? scrapers
    : positionals.map((name) => {
        const found = findScraper(scrapers, name);
        if (!found) throw new Error(`Scraper "${name}" tidak ditemukan. Cek --list.`);
        return found;
      });

  if (selected.length === 0) {
    process.stdout.write('Tidak ada scraper yang dijalankan.\n');
    return 1;
  }

  const timeoutMs = values.timeout ? Number(values.timeout) : undefined;
  const options = {
    ...values,
    streamTimeout: values['stream-timeout'],
    previewChars: values['preview-chars'],
    onDelta: values.stream
      ? (event) => process.stderr.write(`[delta] ${JSON.stringify(event)}\n`)
      : undefined,
  };
  const ctx = {
    input: values.input,
    options,
    downloadPath: values.download,
    serial: values.serial,
    fetchTarget: (url, options = {}) => fetchTarget(url, { timeoutMs, ...options }),
    ...browser,
    ...adb,
  };

  const results = [];
  let failures = 0;

  for (const scraper of selected) {
    const started = Date.now();
    try {
      const payload = await scraper.run(ctx);
      results.push({ name: scraper.name, kind: scraper.kind, ok: true, tookMs: Date.now() - started, data: payload });
      process.stderr.write(`[ok] ${scraper.name} (${Date.now() - started}ms)\n`);
    } catch (error) {
      failures += 1;
      results.push({
        name: scraper.name,
        kind: scraper.kind,
        ok: false,
        tookMs: Date.now() - started,
        data: scrapeFailure(error, scraper.name),
      });
      process.stderr.write(`[fail] ${scraper.name}: ${error?.message ?? error}\n`);
    }
  }

  const payload = results.length === 1 ? results[0] : { results };
  process.stdout.write(`${JSON.stringify(payload, null, values.json ? 2 : 2)}\n`);

  if (values.out) {
    const outPath = path.resolve(values.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stderr.write(`Hasil disimpan: ${outPath}\n`);
  }

  return failures === 0 ? 0 : 1;
}

main(process.argv.slice(2))
  .then((code) => process.exit(code ?? 0))
  .catch((error) => {
    process.stderr.write(`Error: ${error?.message ?? error}\n`);
    process.exit(1);
  });

export { main };
