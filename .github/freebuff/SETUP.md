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

## 3. Jalankan workflow

### Otomatis lewat `prompt.md`

Ubah `prompt.md` di root repo, commit, lalu push ke `main`. Isi file itu dipakai
langsung sebagai prompt agent (`push` dengan `paths: [prompt.md]`).

- Hanya perubahan `prompt.md` yang memicu run.
- Pada trigger push, emulator Android ikut boot.
- `prompt.md` kosong = run gagal dengan pesan jelas.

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

## 4. Hasil: dua artifact

Setiap run mengunggah dua artifact (nama memakai commit + run attempt):

| Artifact | Isi |
| --- | --- |
| `freebuff-output-<sha>-<attempt>` | `ai-response-recap.txt` + semua file yang diubah/dibuat agent (layout folder asli) + `deleted_files.txt` |
| `freebuff-recovery-<sha>-<attempt>` | log attempt, cuplikan pane TUI, riwayat chat freebuff, `recovery-checkpoint/`, plus diagnostik emulator |

`ai-response-recap.txt` berisi hasil akhir agent, jumlah attempt, dan status
terakhir. Job `verify` juga menulis ringkasan ke job summary.

## 5. Cara kerja retry & resume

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

## 6. Keamanan

- Jangan commit `credentials.json` atau token ke repo.
- Cache sesi hanya menyimpan `projects/` dan `recovery-checkpoint/`; file
  `credentials.json` tidak ikut di-cache maupun di-upload sebagai artifact.
- Token di workflow di-mask dengan `::add-mask::` sebelum dipakai.
- Script upload mengirim token lewat stdin, bukan argumen CLI.

## 7. Batasan penting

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

## 8. Troubleshooting

| Gejala | Penyebab / solusi |
| --- | --- |
| `credentials.json tidak ditemukan` | Belum `freebuff login`, atau `FREEBUFF_CONFIG_DIR` salah. |
| `Token disimpan di keychain OS` | Salin token dari keychain lalu pakai `--token-file`, atau login ulang di mesin yang tidak memakai keychain. |
| `repo tidak diketahui` | Jalankan dari folder repo, set `GITHUB_REPOSITORY`, atau pakai `--repo owner/name`. |
| `gh secret set gagal` | `gh auth login` belum dilakukan, atau akun tidak punya akses admin ke repo. |
| `freebuff TUI did not start` | Cek artifact `freebuff-recovery-*`; biasanya token salah/kedaluwarsa atau install CLI gagal. |
| Attempt timeout | Agent belum membuat `.freebuff-ci-done`; lihat log attempt. Naikkan `FREEBUFF_ATTEMPT_TIMEOUT_MINUTES` bila tugas memang panjang. |
