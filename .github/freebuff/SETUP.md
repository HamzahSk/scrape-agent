# Menjalankan Freebuff di GitHub Actions

Workflow `.github/workflows/freebuff.yml` memakai struktur yang sama dengan
`.github/workflows/codex.yml`:

| Job | Isi |
| --- | --- |
| `freebuff-run` | checkout → restore checkpoint → emulator Android (opsional) → `freebuff` dengan retry & resume → artifact + diagnostik |
| `verify` | terapkan hasil agent → install dependency → Playwright (bila dipakai) → syntax check → lint → test → smoke check CLI |

File pendukung:

| File | Fungsi |
| --- | --- |
| `.github/freebuff/upload-token.mjs` | Ambil token freebuff dari kredensial terminal, lalu simpan sebagai secret repo |
| `.github/freebuff/settings.json` | Konfigurasi CLI: model default, reasoning effort, mode, ads |
| `.github/scripts/run-freebuff-with-recovery.sh` | Menjalankan TUI freebuff di tmux, retry, checkpoint worktree, dan recap |

## 1. Login freebuff di terminal

```bash
npm install -g freebuff
freebuff login
```

Token disimpan di salah satu lokasi berikut:

- `~/.config/manicode/credentials.json` (default)
- `$FREEBUFF_CONFIG_DIR/credentials.json` bila kamu mengatur folder config

Bentuk file:

```json
{
  "default": {
    "id": "...",
    "name": "...",
    "email": "...",
    "authToken": "..."
  }
}
```

Token yang dipakai workflow adalah `default.authToken`.

> Versi CLI yang lebih baru dapat memindahkan token ke keychain OS dan
> menyisakan `"tokenStore": "keychain"` di file. Kalau itu terjadi, script akan
> memberi tahu; salin token dari keychain atau gunakan `--token-file`.

## 2. Upload token sebagai secret

Prasyarat: [GitHub CLI](https://cli.github.com/) sudah login (`gh auth login`)
dan kamu punya akses admin ke repo.

Cara termudah, dari root repo:

```bash
node .github/freebuff/upload-token.mjs
```

Script akan:

1. membaca `~/.config/manicode/credentials.json` (atau `FREEBUFF_CONFIG_DIR`);
2. menentukan repo dari `GITHUB_REPOSITORY` atau `gh repo view`;
3. mengirim token ke `gh secret set FREEBUFF_TOKEN` lewat stdin (tidak masuk
   argv / process list);
4. memverifikasi bahwa secret muncul di `gh secret list`.

Opsi yang tersedia:

```bash
# repo dan nama secret lain
node .github/freebuff/upload-token.mjs --repo owner/name --secret FREEBUFF_TOKEN

# folder config freebuff lain
node .github/freebuff/upload-token.mjs --config-dir /path/absolut/ke/config

# token dari file (hindari menempel token di shell)
node .github/freebuff/upload-token.mjs --token-file /tmp/freebuff-token

# cek tanpa mengunggah
node .github/freebuff/upload-token.mjs --dry-run
```

Script tidak pernah mencetak token. Token juga bisa diberikan lewat env
`FREEBUFF_TOKEN`, misalnya dari secret manager lokal.

### Manual

Kalau tidak memakai script:

```bash
# dari file kredensial
jq -r '.default.authToken' ~/.config/manicode/credentials.json \
  | gh secret set FREEBUFF_TOKEN --repo owner/name
```

Atau lewat UI: **Settings → Secrets and variables → Actions → New repository
secret**, nama harus `FREEBUFF_TOKEN`.

## 3. Atur model dan perilaku agent

Edit `.github/freebuff/settings.json`. Script recovery menyalin file ini ke
`$FREEBUFF_CONFIG_DIR/settings.json` sebelum CLI dijalankan, jadi nilainya
berlaku untuk setiap run.

```json
{
  "mode": "DEFAULT",
  "adsEnabled": false,
  "hasSubmittedFirstPrompt": true,
  "freebuffModel": "deepseek/deepseek-v4-flash",
  "freebuffReasoningEfforts": {
    "deepseek/deepseek-v4-flash": "high"
  }
}
```

| Field | Nilai | Arti |
| --- | --- | --- |
| `freebuffModel` | id model kanonik | Model yang dipakai saat sesi dimulai |
| `freebuffReasoningEfforts` | `{ "<model id>": "<effort>" }` | Reasoning effort per model |
| `mode` | `DEFAULT`, `LITE`, `MAX`, `PLAN` | Harness agent; `DEFAULT` paling pas untuk tugas biasa |
| `adsEnabled` | boolean | Tampilkan placement iklan di TUI; `false` disarankan untuk CI |
| `hasSubmittedFirstPrompt` | boolean | `true` melewati suggested prompt untuk pengguna baru |

Catatan:

- Gunakan **id kanonik**, bukan nama tampilan. Default CLI adalah
  `deepseek/deepseek-v4-flash`. Daftar id yang dikenal versi CLI bisa dilihat
dengan mengetik `/model` di terminal, atau dari
  `common/src/constants/freebuff-model-ids.ts` di repo freebuff.
- Nilai `freebuffReasoningEfforts` divalidasi terhadap ladder model. Nilai yang
  tidak didukung model tersebut akan dibuang dan model memakai default-nya.
  DeepSeek V4 memakai `minimal` / `low` / `high` / `max`.
- Field yang tidak dikenal akan diabaikan CLI (loader-nya allowlist).
- Untuk memakai file konfigurasi lain, set
  `FREEBUFF_SETTINGS_FILE=/path/absolut/settings.json`. Hapus `freebuffModel`
  bila ingin selalu mengikuti default CLI.

## 4. Jalankan workflow

### Otomatis lewat `prompt.md`

Ubah `prompt.md` di root repo, commit, lalu push ke `main`. Isi file itu dipakai
langsung sebagai prompt agent (`push` dengan `paths: [prompt.md]`).

- Run otomatis hanya terjadi jika `prompt.md` memuat marker `<freebuff>` atau
  `<freebuff: <session-id>>` (untuk melanjutkan sesi). Tanpa marker, push diabaikan.
- Hanya perubahan `prompt.md` yang memicu run.
- Pada trigger push, emulator Android ikut boot.
- `prompt.md` kosong = run gagal dengan pesan jelas.
- Hasil akhir (`ai-response-recap.txt`) memuat `Session ID:` yang bisa disalin ke
  marker `<freebuff: <id>>` untuk melanjutkan sesi pada run berikutnya.

**Aturan sesi:** resume **hanya** terjadi kalau prompt memuat session id
(`<freebuff: ID>`). Tanpa session id — `<freebuff>` kosong atau
`workflow_dispatch` tanpa marker — run selalu **memulai sesi baru**: riwayat chat
lama di `$FREEBUFF_HOME/projects` dan checkpoint sesi lama dibersihkan, cache
`freebuff-session-*` lama di ref tersebut dihapus, dan TUI dijalankan tanpa
`--continue`. Cache sesi hanya di-restore dengan tag session id yang sama
(step `Resolve Freebuff session marker`).

### Manual

UI: **Actions → Freebuff Scraper Developer → Run workflow**.

- `with_emulator`: centang untuk boot emulator Android (default: tidak, karena
  `sdkmanager` + boot AVD makan ~10 menit).
- `test_emulator_only`: hanya boot & verifikasi emulator, agent dilewati.

Dari CLI:

```bash
gh workflow run freebuff.yml -f with_emulator=true
gh run watch
```

## 5. Hasil: dua artifact

Setiap run mengunggah dua artifact (nama memakai commit + run attempt):

| Artifact | Isi |
| --- | --- |
| `freebuff-output-<sha>-<attempt>` | `ai-response-recap.txt` + semua file yang diubah/dibuat agent (layout folder asli) + `deleted_files.txt` |
| `freebuff-recovery-<sha>-<attempt>` | log attempt, cuplikan pane TUI, riwayat chat freebuff, `recovery-checkpoint/`, plus diagnostik emulator |

`ai-response-recap.txt` berisi hasil akhir agent, jumlah attempt, dan status
terakhir. Job `verify` juga menulis ringkasan ke job summary.

## 6. Cara kerja retry & resume

`.github/scripts/run-freebuff-with-recovery.sh`:

1. Menyiapkan `credentials.json` dari secret `FREEBUFF_TOKEN` supaya TUI tidak
   berhenti di layar login.
2. Menjalankan `freebuff` di dalam sesi **tmux** (pseudo-terminal), karena CLI
   freebuff belum punya mode headless.
3. Mengirim prompt lewat `tmux paste-buffer` + `Enter`.
4. Agent diminta menulis `ai-response-recap.txt` lalu membuat penanda
   `.freebuff-ci-done` setelah pekerjaan dan verifikasi selesai. Penanda itulah
   sinyal selesai untuk script.
5. Setiap attempt punya timeout (`FREEBUFF_ATTEMPT_TIMEOUT_MINUTES`, default
   45 menit). Attempt berikutnya melanjutkan sesi TUI yang sama dengan prompt
   pemulihan, plus backoff `FREEBUFF_RETRY_BASE_SECONDS` →
   `FREEBUFF_RETRY_MAX_SECONDS`.
6. Setiap attempt men-checkpoint worktree (`git diff --binary` + tar untracked)
   ke `$FREEBUFF_HOME/recovery-checkpoint`. Re-run attempt yang sama melanjutkan
   progres, bukan mulai dari nol.

Knob di blok `env:` workflow / script:

| Env | Default | Arti |
| --- | --- | --- |
| `FREEBUFF_MAX_ATTEMPTS` | 4 | jumlah attempt sebelum job gagal |
| `FREEBUFF_ATTEMPT_TIMEOUT_MINUTES` | 45 | timeout per attempt |
| `FREEBUFF_RETRY_BASE_SECONDS` / `_MAX_SECONDS` | 15 / 120 | backoff eksponensial |
| `FREEBUFF_CLI_VERSION` | `latest` | versi npm package `freebuff` |
| `FREEBUFF_CONFIG_DIR` | `$FREEBUFF_HOME` | folder config CLI (absolut) |

## 7. Keamanan

- Jangan commit `credentials.json` atau token ke repo.
- Cache sesi hanya menyimpan `projects/` dan `recovery-checkpoint/`; file
  `credentials.json` tidak ikut di-cache maupun di-upload sebagai artifact.
- Token di workflow di-mask dengan `::add-mask::` sebelum dipakai.
- Script upload mengirim token lewat stdin, bukan argumen CLI.

## 8. Batasan penting

- **Belum ada mode headless.** CLI freebuff masih TUI interaktif; `--print`,
  `--json`, dan `--acp` belum tersedia di rilis npm. Workflow memakai tmux
  sebagai pseudo-terminal, jadi perilakunya bisa berubah bila TUI freebuff
  berubah. Kalau mode headless resmi dirilis, driver di
  `run-freebuff-with-recovery.sh` bisa disederhanakan.
- **Kuota akun.** Pemakaian CI memotong allowance harian akun freebuff kamu;
  jangan pasang `cron` ketat.
- **Token kedaluwarsa.** Umurnya terbatas; script upload memperingatkan bila
  token JWT sudah dekat/sudah kedaluwarsa. Login ulang lalu upload ulang.
- **Ads.** CI tidak menampilkan iklan; ini pemakaian akunmu lewat CLI resmi.
- **Trust repo.** Workflow memakai `--trust-agents`, jadi agent memuat
  `.agents` dan `mcp.json` dari repo. Hanya jalankan pada repo yang kamu percaya.

## 9. Troubleshooting

| Gejala | Penyebab / solusi |
| --- | --- |
| `credentials.json tidak ditemukan` | Belum `freebuff login`, atau `FREEBUFF_CONFIG_DIR` salah. |
| `Token disimpan di keychain OS` | Salin token dari keychain lalu pakai `--token-file`, atau login ulang di mesin yang tidak memakai keychain. |
| `repo tidak diketahui` | Jalankan dari folder repo, set `GITHUB_REPOSITORY`, atau pakai `--repo owner/name`. |
| `gh secret set gagal` | `gh auth login` belum dilakukan, atau akun tidak punya akses admin ke repo. |
| `freebuff TUI did not start` | Cek artifact `freebuff-recovery-*`; biasanya token salah/kedaluwarsa atau install CLI gagal. |
| Model tidak berubah | Pastikan `freebuffModel` memakai id kanonik dan tidak superseded; CLI mengabaikan id yang tidak dikenal dan kembali ke default. |
| Attempt timeout | Agent belum membuat `.freebuff-ci-done`; lihat log attempt. Naikkan `FREEBUFF_ATTEMPT_TIMEOUT_MINUTES` bila tugas memang panjang. |
