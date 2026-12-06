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
tests/                node --test
scripts/lint.js       lint tanpa dependency
prompt.md             instruksi tugas untuk agent (Codex atau free-pi)
```

## Perintah lokal

```bash
npm install
npm run lint
npm test
npm start -- --list
npm start -- example-com --json
npm start -- android-settings --json --out out/settings.json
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
   `scripts/lint.js`, `node --test tests/`, smoke check `node src/index.js --help`.
   Langkah `npm install`/`npm run lint`/`npm test` otomatis dipakai begitu
   `package.json` ada.

Jalankan manual: tab **Actions → free-pi Scraper Developer → Run workflow**.
Secret yang dibutuhkan: `FREEPI_TOKEN`. Detail: `.github/free-pi/SETUP.md`.

## Aturan

- Patuhi `robots.txt`, ToS target, dan rate limit; jangan bypass proteksi berbayar/anti-bot.
- Jangan commit cookie, token, kredensial, atau data pribadi hasil scraping.
- Setiap scraper baru wajib punya minimal satu unit test tanpa jaringan.
