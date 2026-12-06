# Menjalankan free-pi di GitHub Actions

Workflow `.github/workflows/free-pi.yml` memakai alur yang sama dengan
`.github/workflows/codex.yml`:

| Job | Isi |
| --- | --- |
| `freepi-run` | checkout → restore sesi + checkpoint worktree → emulator Android (opsional) → `pi` dengan retry & resume sesi → artifact + diagnostik |
| `verify` | terapkan hasil agent → install dependency → Playwright (bila dipakai) → syntax check → lint → test → smoke check CLI |

## 1. Ambil token free-pi

Token ada di `~/.free-pi/agent/credentials.json` setelah kamu sign in di terminal.

## 2. Simpan sebagai secret repo

```bash
gh secret set FREEPI_TOKEN --repo <user>/<repo> --body "<token-dari-langkah-1>"
```

Atau lewat UI: **Settings → Secrets and variables → Actions → New repository secret**,
nama harus `FREEPI_TOKEN`.

## 3. Jalankan

### Otomatis lewat `prompt.md`

Ubah `prompt.md` di root repo, commit, lalu push. Isi file itu dipakai langsung
sebagai prompt (`push` dengan `paths: [prompt.md]`).

- Hanya perubahan pada `prompt.md` yang memicu run; commit lain diabaikan.
- Pada trigger push, emulator Android ikut boot (agent boleh scrape aplikasi).
- `prompt.md` kosong = run langsung gagal dengan pesan jelas.

### Manual

UI: **Actions → free-pi Scraper Developer → Run workflow**.

- `prompt` kosong = pakai `prompt.md`; isi untuk override sekali jalan.
- `with_emulator` **harus dicentang** untuk boot emulator saat dispatch (default:
  tidak boot, karena `sdkmanager` + boot AVD makan ~10 menit).

Dari CLI:

```bash
gh workflow run free-pi.yml -f model=particle -f with_emulator=true
gh run watch
```

## 4. Hasil: dua artifact

Setiap run mengunggah dua artifact (namanya memakai commit + run attempt):

| Artifact | Isi |
| --- | --- |
| `freepi-output-<sha>-<attempt>` | `ai-response-recap.txt` + semua file yang diubah/dibuat agent (layout folder asli) + `deleted_files.txt`, dan file hasil agent seperti `*.jsonl`, `*.ndjson` |
| `freepi-recovery-<sha>-<attempt>` | `execution-<attempt>.log`, `attempt-*.jsonl` (event stream pi), `last-message-*.txt`, `summary-*.txt`, `sessions/` (file sesi pi), `recovery-checkpoint/`, plus diagnostik emulator (`emulator.log`, `emu-final.png`, `emu-logcat.txt`, `emu-window_dump.xml`, `emu-packages.txt`) |

`ai-response-recap.txt` berisi hasil akhir agent, jumlah attempt, status terakhir,
dan session ID — bisa dibaca tanpa mengunduh apa pun karena job `verify` menulis
ringkasan yang sama ke job summary.

`.github/free-pi/changed-files.py` masih ada sebagai helper lokal
(`python3 .github/free-pi/changed-files.py out-changes`), tetapi workflow sekarang
memakai cara `codex.yml` (artifact `output_artifact/`) supaya job `verify` bisa
langsung menerapkannya.

## 5. Cara kerja retry & resume

`.github/scripts/run-free-pi-with-recovery.sh`:

1. Satu sesi pi per run (`freepi-<run_id>-<run_attempt>`), disimpan di
   `$FREEPI_HOME/sessions` lewat `--session-dir` dan di-cache `actions/cache`
   (`freepi-session-<run_id>-<run_attempt>`).
2. Setiap attempt menjalankan `pi --print --mode json` dengan timeout
   (`FREEPI_ATTEMPT_TIMEOUT_MINUTES`, default 45 menit).
3. Event stream dibaca `.github/free-pi/events.mjs`: attempt dianggap gagal jika
   `agent_settled` tidak muncul, `aborted: true`, ada event error
   (`assistantMessageEvent.type == "error"`), exit code ≠ 0, atau pesan terakhir
   memuat penolakan content/safety policy.
4. Attempt berikutnya melanjutkan **sesi yang sama** (`--session-id`) dengan prompt
   pemulihan ("jangan ulang pekerjaan yang sudah selesai"), plus backoff
   `FREEPI_RETRY_BASE_SECONDS` → `FREEPI_RETRY_MAX_SECONDS`.
5. Setiap attempt men-checkpoint worktree (`git diff --binary` + tar untracked) ke
   `$FREEPI_HOME/recovery-checkpoint`. Job ini me-restore checkpoint di awal, jadi
   re-run attempt yang sama (Re-run failed jobs) melanjutkan progres, bukan nol lagi.

Knob yang bisa diubah di blok `env:` workflow:

| Env | Default | Arti |
| --- | --- | --- |
| `FREEPI_MAX_ATTEMPTS` | 4 | jumlah attempt sebelum job gagal |
| `FREEPI_ATTEMPT_TIMEOUT_MINUTES` | 45 | timeout per attempt |
| `FREEPI_RETRY_BASE_SECONDS` / `_MAX_SECONDS` | 15 / 120 | backoff eksponensial |
| `FREEPI_MODEL` / `FREEPI_THINKING` | `particle` / `low` | model & thinking (bisa dioverride input dispatch) |
| `FREEPI_TOOLS` | kosong | allowlist tool (`read,bash,edit,write,...`) |

## Kenapa pakai `pi`, bukan `free-pi-cli`

`free-pi-cli` adalah aplikasi terminal interaktif: tidak ada mode `--print`, jadi
menggantung di runner. Workflow menjalankan `pi` (agent yang sama) dengan
`models.json` yang menunjuk ke endpoint free-pi:

- base URL: `https://api.freepi.ai/v1` (OpenAI-compatible)
- API key: token free-pi kamu (`$FREEPI_TOKEN`, dibaca `models.json` saat request)
- model, kuota harian, dan credit: sama persis dengan pemakaian di terminal

Pemakaian CI ikut memotong allowance harian akunmu; jangan pasang `cron` ketat.

## Hal yang perlu diingat

- **Token kedaluwarsa.** Umurnya sekitar 3 bulan. Workflow mengecek `exp` dan gagal
  lebih awal dengan pesan jelas (`node .github/free-pi/account.mjs`).
- **Ads tidak tampil di CI.** Workflow mengirim header `x-ad-context: none`.
- **Terms.** Pemakaian lewat API adalah pemakaian akunmu; pastikan kamu sudah
  menerima ToS free-pi (https://freepi.ai/terms).
- **Model pilihan.** Daftar ada di `.github/free-pi/models.json`; default
  `particle` (Particle-1, gratis). Segarkan dengan
  `node .github/free-pi/sync-models.mjs`.
- **Trust proyek.** Workflow memakai `--no-approve`, jadi `AGENTS.md`, skill, dan
  extension dari folder repo tidak dimuat. Ganti ke `--approve` kalau repo sendiri
  dan kamu memang percaya isinya (ubah di `run-free-pi-with-recovery.sh`).
- **`verify` tanpa `package.json`.** Repo ini belum punya `package.json`; job
  `verify` tetap jalan (syntax check, `scripts/lint.js`, `node --test tests/`,
  smoke check `src/index.js`) dan hanya melewati langkah `npm install`.
