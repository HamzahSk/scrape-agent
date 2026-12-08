# Menjalankan free-pi di GitHub Actions

Workflow `.github/workflows/free-pi.yml` memakai **alur yang sama persis** dengan
`.github/workflows/codex.yml`; yang berbeda hanya driver agent-nya (`pi` dengan
provider free-pi):

| Job | Isi |
| --- | --- |
| `freepi-run` | checkout → restore sesi + checkpoint worktree → Android SDK, KVM & emulator (opsional) → `pi` dengan retry & resume sesi → artifact + diagnostik |
| `verify` | terapkan hasil agent → install dependency → Playwright (bila dipakai) → syntax check → lint → test → smoke check CLI |

File pendukung di `.github/free-pi/`:

| File | Fungsi |
| --- | --- |
| `config.json` | Konfigurasi agent: model, thinking, tools, izin baca `AGENTS.md`, dan knob retry/timeout |
| `config.mjs` | Membaca `config.json` lalu mengekspornya sebagai env `FREEPI_*` untuk workflow |
| `upload-token.mjs` | Ambil token free-pi dari kredensial terminal, lalu simpan sebagai secret `FREEPI_TOKEN` |
| `models.json` | Definisi provider `free-pi` (base URL, header iklan, daftar model) untuk `pi` |
| `sync-models.mjs` | Menyegarkan daftar model di `models.json` |
| `account.mjs` | Cek token + tampilkan sisa allowance harian (tidak pernah mencetak token) |
| `events.mjs` | Membaca event stream `pi --mode json` (status attempt & pesan terakhir) |
| `changed-files.py` | Helper lokal, tidak dipakai workflow (job `verify` memakai cara `codex.yml`) |

## 1. Ambil token free-pi

Token ada di `~/.free-pi/agent/credentials.json` setelah kamu sign in di terminal:

```bash
npx -y free-pi-cli@latest
```

## 2. Upload token sebagai secret

Prasyarat: [GitHub CLI](https://cli.github.com/) sudah login (`gh auth login`)
dan kamu punya akses admin ke repo.

```bash
node .github/free-pi/upload-token.mjs
```

Script akan:

1. membaca `~/.free-pi/agent/credentials.json` (atau `FREEPI_CONFIG_DIR`);
2. mencari nilai token yang paling relevan (cabang `free-pi`, kunci mirip
   `authToken`/`accessToken`, JWT dengan klaim `exp`);
3. menentukan repo dari `GITHUB_REPOSITORY` atau `gh repo view`;
4. mengirim token ke `gh secret set FREEPI_TOKEN` lewat stdin (tidak masuk
   argv / process list);
5. memverifikasi bahwa secret muncul di `gh secret list`.

Opsi:

```bash
node .github/free-pi/upload-token.mjs --repo owner/name
node .github/free-pi/upload-token.mjs --config-dir ~/.free-pi/agent
node .github/free-pi/upload-token.mjs --token-file /path/token   # hindari tempel token di shell
node .github/free-pi/upload-token.mjs --dry-run                  # cek tanpa unggah
```

Script tidak pernah mencetak token; ia hanya menampilkan sumber token, akun,
panjang token, dan sisa masa berlaku. Token juga bisa diberikan lewat env
`FREEPI_TOKEN`. Alternatif manual: **Settings → Secrets and variables → Actions
→ New repository secret**, nama harus `FREEPI_TOKEN`.

## 3. Atur model dan perilaku agent

Edit `.github/free-pi/config.json`:

```json
{
  "agent": {
    "model": "particle",
    "thinking": "medium",
    "tools": "",
    "approveProject": false
  },
  "recovery": {
    "maxAttempts": 4,
    "attemptTimeoutMinutes": 45,
    "retryBaseSeconds": 15,
    "retryMaxSeconds": 120
  }
}
```

| Field | Nilai | Arti |
| --- | --- | --- |
| `agent.model` | id model di `models.json` | Model `free-pi/<id>`; id yang tidak ada langsung ditolak sebelum run |
| `agent.thinking` | `off`, `minimal`, `low`, `medium`, `high`, `max` | Thinking level `pi --thinking` |
| `agent.tools` | daftar tool dipisah koma | Allowlist tool (`read,bash,edit,write,...`); kosong = default `pi` |
| `agent.approveProject` | boolean | `true` memuat `AGENTS.md`, skill, dan extension repo (`--approve`); default `false` |
| `recovery.maxAttempts` | ≥ 1 | Jumlah attempt sebelum job gagal |
| `recovery.attemptTimeoutMinutes` | ≥ 1 | Timeout per attempt |
| `recovery.retryBaseSeconds` / `retryMaxSeconds` | ≥ 0 | Backoff eksponensial antar attempt |

Step **Load free-pi configuration** menjalankan `node .github/free-pi/config.mjs`
yang menulis `FREEPI_MODEL`, `FREEPI_THINKING`, `FREEPI_TOOLS`, `FREEPI_APPROVE`,
dan knob retry ke `$GITHUB_ENV`. Prioritasnya: input dispatch → env yang sudah
di-set → `config.json` → default script.

Cek tanpa menjalankan workflow:

```bash
node .github/free-pi/config.mjs --print
INPUT_MODEL=deepseek-v4-flash node .github/free-pi/config.mjs --print
```

Nama model hanya boleh yang terdaftar di `models.json`; segarkan daftarnya dengan
`node .github/free-pi/sync-models.mjs`.

## 4. Jalankan workflow

### Otomatis lewat `prompt.md`

Trigger `push` aktif untuk `paths: ["prompt.md"]`. Namun agent **hanya** dijalankan
bila `prompt.md` memuat salah satu marker:

| Marker | Perilaku |
| --- | --- |
| `<freepi>` | Mulai sesi baru (job agent jalan) |
| `<freepi: SESSION_ID>` | Lanjutkan sesi dengan id tersebut (resume lintas run) |
| *(tidak ada marker)* | Push **tidak menjalankan agent** sama sekali — tanpa biaya/kuota, tapi juga tanpa verify |

> **Aturan sesi:** resume **hanya** terjadi kalau prompt benar-benar memuat
> `SESSION_ID` (`<freepi: ID>`). Tanpa session id — baik `prompt.md` berisi
> `<freepi>` kosong maupun `workflow_dispatch` tanpa marker — run selalu
> **memulai sesi baru**: cache sesi lama tidak di-restore, transcript lama di
> `$FREEPI_HOME/sessions` dibersihkan, dan cache `freepi-session-*` lama di ref
> itu dihapus. Jadi tidak ada lagi run yang “nyangkut” melanjutkan sesi
> sebelumnya tanpa diminta.

Marker bisa ditaruh di komentar `#` atau di mana pun di dalam file.
`<freepi: SESSION_ID>` membuat run melanjutkan sesi yang sama persis (konteks
percakapan + worktree dari cache branch), jadi kamu bisa bekerja berkali-kali
melalui beberapa commit `prompt.md` di sesi yang sama.

```markdown
# Marker sesi free-pi
#   <freepi>              -> mulai sesi baru
#   <freepi: ID>          -> lanjutkan sesi dengan ID tersebut
#
Unduh aplikasi ini pake chromium atau emulator ...
```

**Di mana dapat session id?** Setiap run yang menjalankan agent menampilkan di
**job summary** (tab Summary pada run) blok berisi `<freepi: ID>` yang bisa
langsung di-copy; id yang sama juga ada di `ai-response-recap.txt`
(`Session ID: ...`, ada di artifact `freepi-output-*`).

### Manual

UI: **Actions → free-pi Scraper Developer → Run workflow**.

- `prompt` kosong = pakai `prompt.md`; isi untuk override sekali jalan.
  Tanpa `<freepi: ID>` di prompt, run dimulai sebagai **sesi baru**.
- `model`, `thinking`, `tools` kosong = pakai `config.json`.
- `with_emulator`: centang untuk boot emulator Android (default: tidak, karena
  `sdkmanager` + boot AVD makan ~10 menit).
- `test_emulator_only`: hanya boot & verifikasi emulator, agent dilewati
  (job `verify` juga dilewati).

Dari CLI:

```bash
gh workflow run free-pi.yml -f model=particle -f with_emulator=true
gh run watch
```

## 5. Hasil: dua artifact

| Artifact | Isi |
| --- | --- |
| `freepi-output-<sha>-<attempt>` | `ai-response-recap.txt` + semua file yang diubah/dibuat agent (layout folder asli) + `deleted_files.txt` |
| `freepi-recovery-<sha>-<attempt>` | `execution-<attempt>.log`, `attempt-*.jsonl` (event stream `pi`), `last-message-*.txt`, `summary-*.txt`, `sessions/`, `recovery-checkpoint/`, plus diagnostik emulator (`emulator.log`, `emulator-packages.txt`, `emulator-accel-check.txt`, `emulator.pid`, `emu-smoke.png`, `emu-final.png`, `emu-logcat.txt`, `emu-window_dump.xml`) |

`ai-response-recap.txt` berisi hasil akhir agent, jumlah attempt, status terakhir,
dan session ID. Job `verify` menulis ringkasan dependency & jumlah file JS ke job
summary, termasuk blok `<freepi: ID>` untuk melanjutkan sesi pada run berikutnya.

## 6. Cara kerja retry & resume

`.github/scripts/run-free-pi-with-recovery.sh`:

1. Resume vs sesi baru ditentukan di satu tempat
   (`.github/workflows/free-pi.yml`, step `Check <freepi> marker`):
   - `<freepi: ID>` → `FREEPI_SESSION_ID=ID`, cache tag `ID` (hanya cache milik
     sesi itu yang di-restore, ambil yang terbaru).
   - `<freepi>` / tanpa marker → `FREEPI_FORCE_NEW_SESSION=1`, cache tag
     `new-<run_id>-<run_attempt>` yang tidak pernah match cache lama, plus step
     `Purge stale free-pi session caches` menghapus cache `freepi-session-*` lama
     di ref tersebut.
2. `run-free-pi-with-recovery.sh` memakai sesi `pi` yang sama untuk semua attempt
   dalam run (disimpan di `$FREEPI_HOME/sessions` lewat `--session-dir`). Untuk
   sesi baru, transcript lama di folder itu ikut dibersihkan lebih dulu.
3. Setiap attempt menjalankan `pi --print --mode json` dengan timeout.
4. Event stream dibaca `.github/free-pi/events.mjs`: attempt dianggap gagal jika
   `agent_settled` tidak muncul, `aborted: true`, ada event error, exit code ≠ 0,
   atau pesan terakhir memuat penolakan content/safety policy.
5. Attempt berikutnya melanjutkan **sesi yang sama** (`--session-id`) dengan prompt
   pemulihan, plus backoff `retryBaseSeconds` → `retryMaxSeconds`.
6. Setiap attempt men-checkpoint worktree (`git diff --binary` + tar untracked) ke
   `$FREEPI_HOME/recovery-checkpoint`; job me-restore checkpoint di awal saat
   resume, sehingga re-run tidak mulai dari nol.

## Kenapa pakai `pi`, bukan `free-pi-cli`

`free-pi-cli` adalah aplikasi terminal interaktif tanpa mode `--print`, jadi
menggantung di runner. Workflow menjalankan `pi` (agent yang sama) dengan
`models.json` yang menunjuk ke endpoint free-pi:

- base URL: `https://api.freepi.ai/v1` (OpenAI-compatible)
- API key: token free-pi kamu (`$FREEPI_TOKEN`, dibaca `models.json` saat request)
- model, kuota harian, dan credit: sama dengan pemakaian di terminal

Pemakaian CI ikut memotong allowance harian akunmu; jangan pasang `cron` ketat.

## Keamanan & batasan

- Jangan commit `credentials.json` atau token ke repo.
- Cache sesi hanya menyimpan folder sesi & checkpoint; token tidak ikut di-cache
  maupun di-upload sebagai artifact.
- Token di workflow di-mask dengan `::add-mask::` sebelum dipakai.
- Script upload mengirim token lewat stdin, bukan argumen CLI.
- **Token kedaluwarsa.** Umurnya terbatas; `account.mjs` mengecek `exp` dan job
  gagal lebih awal dengan pesan jelas. Sign in ulang lalu upload ulang.
- **Ads tidak tampil di CI** karena `models.json` mengirim `x-ad-context: none`.
- **Terms.** Pemakaian lewat API adalah pemakaian akunmu; pastikan kamu sudah
  menerima ToS free-pi (https://freepi.ai/terms).
- **Trust proyek.** Default `--no-approve`, jadi `AGENTS.md`, skill, dan extension
  repo tidak dimuat. Set `agent.approveProject: true` hanya untuk repo sendiri.

## Troubleshooting

| Gejala | Penyebab / solusi |
| --- | --- |
| `Secret FREEPI_TOKEN is missing` | Belum upload token (`node .github/free-pi/upload-token.mjs`). |
| `Model "..." tidak ada di models.json` | Typo id model; lihat daftar di pesan error atau jalankan `sync-models.mjs`. |
| `credentials.json tidak ditemukan` | Belum sign in, atau `FREEPI_CONFIG_DIR` salah. |
| `Tidak ada token yang bisa dibaca` | Struktur credentials berubah; pakai `--token-file` atau sign in ulang. |
| Token expired | Sign in ulang lalu upload ulang token. |
| `repo tidak diketahui` | Jalankan dari folder repo, set `GITHUB_REPOSITORY`, atau pakai `--repo owner/name`. |
| `free-pi did not complete after N attempts` | Cek artifact `freepi-recovery-*`; naikkan `attemptTimeoutMinutes` bila tugas memang panjang. |
| `test_emulator_only` tidak menjalankan `verify` | Memang begitu; job `verify` di-skip agar tidak menunggu artifact yang tidak ada. |
