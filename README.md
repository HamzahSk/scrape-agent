# scrape-agent

Toolkit scraping **website** dan **aplikasi Android** berbasis Node.js.
Agent (Codex) dijalankan otomatis lewat GitHub Actions: menulis scraper, menjalankan test,
dan memakai Chromium (Playwright) serta emulator Android (adb + uiautomator) untuk verifikasi.

## Stack

| Bagian | Teknologi |
| --- | --- |
| Runtime | Node.js 22, ESM (`"type": "module"`) |
| Web dinamis | Playwright (Chromium) |
| Web statis / API | `fetch` + cheerio |
| Scraper standalone | `snaptik-toolkit.js`, `chatgpt-toolkit.js`, `melolo-toolkit.js` (Node `fetch` + stream, tanpa Chromium) |
| Aplikasi Android | `adb`, `uiautomator dump`, `screencap` |
| Test | `node --test` |
| CI | GitHub Actions (`ubuntu-24.04`, KVM untuk emulator) |

## Struktur

```
src/
  index.js            CLI: --list, <nama>, --all, --json, --out
  core/
    fetcher.js        fetch + timeout + retry
    browser.js        Playwright context helper
    adb.js            adb, launchApp, uiDump, extractTexts, screenshot, tap, swipe
    registry.js       auto-load src/sites/*.js + validasi
  sites/
    example-com.js    contoh scraper web
    android-settings.js contoh scraper app via adb
    snaptik.js        adapter registry untuk snaptik-toolkit.js
    chatgpt.js        adapter registry untuk chatgpt-toolkit.js
    melolo.js         adapter registry untuk melolo-toolkit.js
tests/                node --test
scripts/lint.js       lint tanpa dependency
prompt.md             instruksi tugas untuk agent (Codex atau free-pi)
scrapers/
  youtube-toolkit.js  scraper YouTube standalone
  snaptik-toolkit.js  scraper TikTok/SnapTik standalone
  chatgpt-toolkit.js  scraper ChatGPT Android anonim standalone
  gptmail-toolkit.js  scraper temporary mail GPTMail standalone
  melolo-toolkit.js   scraper aplikasi Melolo (drama) standalone
```

## Perintah lokal

```bash
npm install
npm run lint
npm test
npm start -- --list
npm start -- example-com --json
npm start -- android-settings --json --out out/settings.json
npm start -- snaptik --input "https://vt.tiktok.com/ZSs7YHBNJ/" --json
npm start -- snaptik --input "https://vt.tiktok.com/ZSs7YHBNJ/" --format audio --download out/audio.mp3
npm run chatgpt -- --input "Jelaskan Node.js dalam satu paragraf" --json
npm run chatgpt -- --input "Halo" --model auto --stream
npm run gptmail -- --action domains
npm run gptmail -- --name demo --domain swiftotter.cyou --json
npm run gptmail -- --action stream --input "demo@swiftotter.cyou" --duration 60000
npm start -- melolo --action detail --input 7714910958103055365 --json
npm start -- melolo --input billionaire --action search --json
```

Scraper baru cukup tambah file di `src/sites/`:

```js
export default {
  name: 'situs-baru',
  kind: 'web', // atau 'android'
  target: 'https://contoh.id',
  async run({ fetchTarget, withBrowser, adb, uiDump }) {
    const { body } = await fetchTarget(this.target);
    return { panjang: body.length };
  },
};
```

## SnapTik standalone (tanpa Chromium)

`scrapers/snaptik-toolkit.js` sengaja tidak mengimpor helper repo atau Playwright. Salin satu file
tersebut ke project Node.js 22 lain, lalu pakai langsung:

```js
import snaptik from './scrapers/snaptik-toolkit.js';

const hasil = await snaptik('https://vt.tiktok.com/ZSs7YHBNJ/', {
  format: 'video', // auto | video | audio | no_watermark_hd | no_watermark | watermark_hd | watermark | slideshow | zip
});

console.log(hasil.result.download_url);

await snaptik('https://vt.tiktok.com/ZSs7YHBNJ/', {
  format: 'audio',
  outputPath: 'out/tiktok.mp3',
});
```

Alur jaringan yang dipakai (hasil inspeksi DevTools/Chrome):

1. `POST https://snaptik.fi/api/tiktok` dengan JSON `{ "url": "<url TikTok>" }`.
2. Respons berisi metadata (`title`, `author`, `statistics`, `duration`) dan
   `download_link` berisi `no_watermark_hd`, `no_watermark`, `watermark_hd`,
   `watermark`, dan `mp3` sesuai yang disediakan SnapTik.
3. Tautan media mengarah ke `https://f2.snaptik.fit/tiktok/download?key=...` dan
   mengembalikan `video/mp4`, `audio/mpeg`, atau `application/zip` secara langsung.
4. URL pendek `vt.tiktok.com`/`vm.tiktok.com` di-resolve lewat redirect HTTP untuk
   mendapatkan `video_id` kanonik. Kegagalan resolve tidak menggagalkan metadata.

Envelope hasil mengikuti pola `youtube-toolkit.js`:

```json
{
  "status": 200,
  "success": true,
  "message": "Media TikTok berhasil diproses",
  "source": "snaptik",
  "result": {
    "video_id": "7623277464097246471",
    "title": "#a7x #avengedsevenfold",
    "author": { "nickname": "𝕯", "unique_id": "svndradav" },
    "format": "no_watermark",
    "file_name": "#a7x #avengedsevenfold-no-watermark.mp4",
    "download_url": "https://f2.snaptik.fit/tiktok/download?key=...",
    "available_formats": ["no_watermark", "watermark", "mp3"],
    "file": { "path": "out/video.mp4", "bytes": 3762143, "content_type": "video/mp4" }
  }
}
```

Opsi `outputPath`/`downloadPath` membuat unduhan streaming ke disk dengan batas ukuran
(`maxDownloadBytes`, default 1 GiB), timeout, dan pembersihan file parsial bila gagal.
Tautan SnapTik bersifat sementara; ambil ulang metadata bila tautan sudah kedaluwarsa.

## ChatGPT Android standalone (tanpa login)

`scrapers/chatgpt-toolkit.js` memakai endpoint guest yang dipanggil aplikasi Android
ChatGPT `1.2026.335`. Tidak ada login, API key, token akun, atau cookie yang disimpan di
repo; sesi baru membuat identitas guest sendiri dan mempertahankan cookie Cloudflare dari
respons server.

```js
import { chatgptToolkit, createChatSession, streamChat } from './scrapers/chatgpt-toolkit.js';

const hasil = await chatgptToolkit('Jelaskan Node.js dalam satu paragraf');
console.log(hasil.result.text);

const sesi = createChatSession();
await sesi.chat('Pertanyaan pertama');
await sesi.chat('Pertanyaan lanjutan'); // memakai conversation_id + parent_message_id

for await (const event of streamChat('Tulis jawaban bertahap')) {
  if (event.type === 'delta') process.stdout.write(event.text);
  if (event.type === 'done') console.log('\nSelesai:', event.result.result.message_id);
}
```

Alur anonim yang dipakai ke `https://android.chat.openai.com`:

1. `GET /backend-api/me` untuk profil guest dan cookie Cloudflare.
2. `POST /backend-anon/sentinel/chat-requirements` untuk token guest; respons juga
   menetapkan cookie `oai-sc` yang wajib dikirim pada request berikutnya.
3. `POST /backend-anon/conversation/init` (`{}` untuk chat baru, atau `conversation_id`).
4. `POST /backend-anon/f/conversation/prepare` untuk menyiapkan turn.
5. `POST /backend-anon/f/conversation` yang mengembalikan SSE `text/event-stream`;
   delta teks diambil dari patch `/message/content/parts/0`, lalu diakhiri `[DONE]`.

Envelope hasil sama dengan scraper lain:

```json
{
  "status": 200,
  "success": true,
  "message": "Chat anonim berhasil diproses",
  "source": "chatgpt-android-anon",
  "result": {
    "conversation_id": "conversation-id",
    "message_id": "assistant-message-id",
    "parent_message_id": "assistant-message-id",
    "text": "Jawaban ChatGPT",
    "model": "auto",
    "model_slug": "gpt-6",
    "plan_type": "guest",
    "streamed": true
  }
}
```

`--stream` menampilkan event delta ke `stderr`, sedangkan JSON hasil akhir tetap ditulis ke
`stdout` agar bisa dipipe. Endpoint guest tunduk pada rate limit dan kuota OpenAI; scraper
ini tidak mencoba melewati batas tersebut atau mengakses fitur yang membutuhkan akun.

## GPTMail temporary mail standalone

`scrapers/gptmail-toolkit.js` memakai endpoint yang dipanggil UI
`https://mail.chatgpt.org.uk` (hasil inspeksi DevTools Network), tanpa login dan tanpa
Chromium. Sesi web diverifikasi lewat `POST /api/browser-verification` (cookie
`gm_browser_verified`), lalu setiap alamat mendapat token inbox sendiri di header
`x-inbox-token`. API key resmi (`--api-key` atau `GPTMAIL_API_KEY`) opsional; kunci API
publik harian juga bisa diambil sendiri lewat `GET /api/public-key-status?reveal=1`.

```js
import {
  createGptMailInbox,
  streamGptMailInbox,
  readGptMailInbox,
  createGptMailSession,
} from './scrapers/gptmail-toolkit.js';

const inbox = await createGptMailInbox({ name: 'demo.test', domain: 'swiftotter.cyou' });
console.log(inbox.result.email);

// Nama kustom, atau acak dari katalog domain publik:
await createGptMailInbox({ name: 'checkout' });
await createGptMailInbox({});

const session = createGptMailSession({ email: inbox.result.email });
const email = await session.waitForEmail({ subjectIncludes: 'verification', timeoutMs: 120_000 });
const detail = await session.getEmail(email.id);
console.log(detail.verification_code, detail.text);

for await (const event of streamGptMailInbox({ email: inbox.result.email, durationMs: 60_000 })) {
  if (event.type === 'new_email') console.log(event.email.subject);
}
```

Alur jaringan yang dipakai:

1. `GET /api/domains/public?view=bootstrap` — katalog domain publik, subdomain
   (`wildcard`/`children`), dan `mx_target`.
2. `POST /api/browser-verification` (`{}`) — mengeset cookie `gm_browser_verified`;
   wajib untuk request sesi web (`credentials: same-origin`).
3. `POST /api/inbox-token` `{ email, include_emails }` — membalas `auth.token`
   (`x-inbox-token`) dan inbox awal (`cursor`, `has_more`, `next_cursor`).
4. `GET /api/emails?email=...` — daftar email; paginasi dengan
   `before_timestamp` + `before_id`. `GET /api/emails/changes?email=...&since=<cursor>`
   untuk polling.
5. `GET /api/emails/stream?email=...&since=<cursor>` — SSE `text/event-stream` dengan
   event `connected`, `new_email`, `cursor`, `stream_complete`; scraper menyambung ulang
   memakai `since` dan delay 5s/15s/30s/60s.
6. `GET /api/email/{id}?email=...` — detail (`content`, `html_content`, `headers`,
   `attachments`); `DELETE /api/email/{id}` hapus satu, `DELETE /api/emails/clear`
   kosongkan inbox (ulang selama `has_more`).
7. `POST /api/generate-email` `{ prefix, domain }` dengan header `x-api-key` bila API key
   tersedia; `POST /api/private-domains/unlock` `{ email, password }` untuk inbox privat.
8. `GET /api/generate-identity` (identitas acak), `GET /api/stats` (statistik situs).

Envelope hasil mengikuti pola scraper lain:

```json
{
  "status": 200,
  "success": true,
  "message": "Inbox GPTMail berhasil dibuat",
  "source": "gptmail",
  "result": {
    "email": "demo.test@swiftotter.cyou",
    "name": "demo.test",
    "domain": "swiftotter.cyou",
    "inbox": { "emails": [], "count": 0, "cursor": 1796612587, "has_more": false },
    "auth": { "token": "eyJzaWQ...", "expires_at": 1796613187 }
  }
}
```

Aksi CLI: `domains`, `inbox` (default), `stream`, `read`, `delete`, `clear`, `stats`,
`identity`. Email disimpan sekitar 24 jam; API key hanya melayani domain publik, bukan
domain privat/members-only.

## Melolo Android standalone

`scrapers/melolo-toolkit.js` memakai API aplikasi Melolo `5.5.6`
(`com.worldance.drama`, host `https://api.tmtreader.com`). Hasil analisis trafik
emulator (mitmproxy + patch `res/xml` network security config):

1. `GET /i18n_novel/search/page/v1/` — pencarian buku/serial.
2. `GET /i18n_novel/search/suggest/v1/` — saran kata kunci.
3. `GET /i18n_novel/bookmall/tab/v1/` — tab dan sel beranda (judul, id sel).
4. `GET /i18n_novel/book/category/list/v1/` — kategori (Romance, Billionaire, ...).
5. `GET /i18n_novel/ugc/comment/book/list/v1/` — komentar serial.
6. `POST /novel/player/video_detail/v1/` — metadata serial + daftar episode
   (`vid`, `vid_index`, `duration`, cover). Parameter `series_id` = `book_id`.
7. `POST /novel/player/multi_video_detail/v1/` — detail banyak serial sekaligus.
8. `POST /novel/player/video_model/v1/` — URL MP4 bertanda tangan; `x-argus`,
   `x-gorgon`, `x-khronos`, `x-ladon` dibuat native oleh aplikasi.

```js
import melolo from './scrapers/melolo-toolkit.js';

const cari = await melolo('billionaire', { limit: 10 });
const detail = await melolo({ action: 'detail', seriesId: '7714910958103055365' });
console.log(detail.result.series.title, detail.result.episodes.length);

// URL video: pakai payload video_model hasil rekaman trafik aplikasi.
const stream = await melolo({ action: 'stream', videoModel: payload, quality: '720p' });
console.log(stream.result.stream_url);

await melolo({ action: 'download', videoModel: payload, quality: '720p', outputPath: 'out/melolo.mp4' });
```

Aksi CLI: `search`, `suggest`, `detail`, `episodes`, `stream`, `download`,
`categories`, `comments`, `recommendations`, `tabs`. `--model-file` menerima JSON
`video_model` hasil rekaman, `--signed-headers` menerima JSON header sesi aplikasi
(atau env `MELOLO_SIGNED_HEADERS`). Tanpa payload `video_model`, endpoint membalas
`300001 shark risk control error` dan scraper berhenti dengan kode
`MELOLO_SIGNATURE_REQUIRED`.

Pemutaran ulang request `video_model` yang identik (URL, body, dan semua header
termasuk `x-argus`/`x-gorgon` dari aplikasi) tetap ditolak dari host, jadi
penjagaan tidak hanya di header. Header sesi yang sudah direkam cepat
kedaluwarsa; payload `video_model` lebih praktis dipakai ulang.

Catatan hasil verifikasi:

- `video_detail` mengembalikan metadata lengkap dan seluruh episode. Nilai
  `series_id` numerik kehilangan presisi di JavaScript, jadi scraper memakai
  `series_id_str`.
- `video_model` yang direkam dari aplikasi sudah diuji: semua `main_url` adalah
  base64 dari URL MP4 CDN (`v16-ml.melolostatic.com`), HTTP 206, `video/mp4`,
  isi `ftypisom` (tidak terenkripsi), dan unduhan penuh berhasil.
- Pencarian dari host tanpa tanda tangan hanya mengembalikan sebagian hasil
  (bagian video butuh sesi aplikasi); metadata per `book_id` tetap penuh.
- Aksi `recommendations` menurunkan saran dari tag `category_schema` lewat
  endpoint pencarian, bukan endpoint rekomendasi khusus.

## Busuu (cookie sesi sendiri)

Scraper registry `busuu` membaca dashboard, daftar kursus yang dimiliki,
progress, kurikulum, dan konten lesson berikutnya dari akun Busuu pengguna
sendiri. Aksi scraper hanya `GET`; output tidak memuat uid, email, nama,
atau token akun. Modul yang sama mengekspor `submitBusuuExercise`,
`submitBusuuFinished`, dan `fetchBusuuUserUuid` untuk mengirim event
progress jawaban yang dipilih pengguna (dipakai fitur `.busuu learn`
roccky_bot) — bukan auto-answer dan tidak mengubah kursus/setting.

Cookie sesi dibaca dari env `BUSU_COOKIE` (header `a=1; b=2`, JSON
Cookie-Editor, atau Playwright storageState) atau opsi `--cookie`. Jangan
commit cookie; di GitHub Actions simpan sebagai repository secret bernama
`BUSU_COOKIE`.

```bash
BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action dashboard --json
BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action courses --json
BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action progress --language en --json
BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action curriculum --level a2 --json
BUSU_COOKIE='a=1; b=2' node src/index.js busuu --action lesson --json
```

`lesson` mengambil objective berikutnya yang belum selesai lalu memuat
exercise-nya; `correctAnswer` hanya disertakan bila `--answers` diberikan.
Opsi lain: `--course <pack-id>` (default `course_pack_<bahasa>_complete`)
dan `--unit <unit-id>` untuk lesson tertentu.

Endpoint `api.busuu.com` yang dipakai (terverifikasi via probe Chromium
GitHub, workflow `busuu-probe.yml`):

| Fungsi | Endpoint |
| --- | --- |
| Profil & bahasa belajar | `GET /users/me`, GraphQL `getMe` |
| Daftar kursus per bahasa | `GET /api/courses-overview` |
| Kurikulum course pack | `GET /api/course-pack/<pack_id>` |
| Bab kurikulum (GraphQL) | `POST /graphql` operasi `getChapters` |
| Progress per bahasa | `GET /api/v2/progress/<language>` |
| Level selesai | `GET /progress/completed_level` |
| Lesson selesai | `GET /progress/users/<uid>/completed-lessons` |
| Streak | `GET /api/users/progress/streak` |
| Progress tata bahasa | `GET /api/grammar/progress`, `GET /api/v2/component/grammar_review_<language>` |
| Study plan | `GET /study_plan/stats` |
| Konten lesson/exercise | `GET /api/v2/component/<unit_id>` |
| Submit exercise (viewed/graded/finished) | `POST /progress` → 204 |
| Submit exercise selesai | `POST /v3/progress` → 200 |
| UUID pengguna untuk `user_id` v3 | `POST /graphql` query `{ me { id } }` |

Endpoint submit terverifikasi 2026-12-25 lewat workflow
`busuu-submit-probe.yml` (mode `solve`) yang menyelesaikan satu lesson
berikutnya di web Busuu: progress selesai naik 745 → 750 entri dan lesson
selesai unik 188 → 189. Payload `/progress` berisi
`{events:[{verb, platform, uid, language, interface_language,
client_version, session_id, activity_id, exercise_id, ts, score,
exercise_type, graded, grammar, vocab, session_order, params:{source,
activity_type, input_text, entity_id, skipped, grammar_topic_id}}], uid}`;
verb `finished` untuk objective/unit/activity menutup lesson. Payload
`/v3/progress` berisi `{events:[{transaction_id, user_id, start_time,
end_time, timestamp, platform, client_version, learning_item_type,
learning_item_id, learning_item_details:{interface_language,
course_language, exercise_type, gradable, passed, activity_id,
objective_id, source, pack_level_id, learning_scope_type,
learning_scope_id}}]}`.

Workflow `busuu.yml` menjalankan aksi-aksi di atas di runner GitHub dengan
secret `BUSU_COOKIE` dan mengunggah output JSON teredaksi sebagai artifact
retensi 1 hari.

## Workflow Codex

`.github/workflows/codex.yml`

1. **codex-run** — checkout, restore session checkpoint, boot Android emulator (KVM,
   `scrape_avd`, `adb` siap dipakai), lalu menjalankan `prompt.md` via
   `.github/scripts/run-codex-with-recovery.sh` (retry + resume sesi).
   Hasil kerja diunggah sebagai artifact `codex-output-*`, diagnostik di `codex-recovery-*`
   (termasuk `emulator.log`, `emu-logcat.txt`, `emu-final.png`, `emu-window_dump.xml`).
2. **verify** — `npm ci`, install Chromium Playwright bila dipakai, cek sintaks semua file JS,
   `npm run lint`, `npm test`, smoke check `node src/index.js --help`.

Jalankan manual: tab **Actions → Codex Scraper Developer → Run workflow**.
Secret yang dibutuhkan: `XINGCHIAPI_API_KEY`.

## Workflow free-pi

`.github/workflows/free-pi.yml` memakai alur yang sama, tapi agentnya jalan di atas
model free-pi (`pi` + endpoint `https://api.freepi.ai/v1`).

1. **freepi-run** — checkout, restore cache sesi + checkpoint worktree, boot emulator
   Android (push selalu; dispatch hanya bila `with_emulator` dicentang), lalu `prompt.md`
   dijalankan via `.github/scripts/run-free-pi-with-recovery.sh` (timeout per attempt,
   retry + resume sesi yang sama, checkpoint tiap attempt).
   Hasil: artifact `freepi-output-*`, diagnostik `freepi-recovery-*`, dan
   `ai-response-recap.txt` (status pemulihan + jawaban akhir).
2. **verify** — Node 22, Playwright Chromium bila dipakai, cek sintaks semua file JS,
   `scripts/lint.js`, `npm test`, smoke check `node src/index.js --help`.
   Langkah `npm install`/`npm run lint`/`npm test` otomatis dipakai begitu
   `package.json` ada.

Jalankan manual: tab **Actions → free-pi Scraper Developer → Run workflow**.
Secret yang dibutuhkan: `FREEPI_TOKEN`. Detail: `.github/free-pi/SETUP.md`.

## Aturan

- Patuhi `robots.txt`, ToS target, dan rate limit; jangan bypass proteksi berbayar/anti-bot.
- Jangan commit cookie, token, kredensial, atau data pribadi hasil scraping.
- Setiap scraper baru wajib punya minimal satu unit test tanpa jaringan.
