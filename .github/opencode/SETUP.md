# Menjalankan OpenCode di GitHub Actions

Workflow `.github/workflows/opencode.yml` memakai struktur yang sama dengan
`.github/workflows/codex.yml`:

| Job | Isi |
| --- | --- |
| `opencode-run` | checkout -> restore checkpoint -> emulator Android (opsional) -> FreeLLMAPI -> `opencode run` dengan retry & resume -> artifact + diagnostik |
| `verify` | terapkan hasil agent -> install dependency -> Playwright (bila dipakai) -> syntax check -> lint -> test -> smoke check CLI |

File pendukung:

| File | Fungsi |
| --- | --- |
| `.github/scripts/run-opencode-with-recovery.sh` | Menjalankan `opencode run --format json`, retry, resume sesi, checkpoint worktree, dan recap |
| `.github/opencode/SETUP.md` | Dokumen ini |

## Kenapa FreeLLMAPI?

[FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi) adalah gateway
OpenAI-compatible yang menggabungkan banyak free tier provider di balik satu
base URL `/v1`. OpenCode cukup diarahkan ke gateway itu sebagai provider custom
`@ai-sdk/openai-compatible`; model `auto` membiarkan FreeLLMAPI memilih model
yang tersedia.

Penting: FreeLLMAPI bersifat **self-hosted/local-first**. Tidak ada endpoint
publik gratis dari proyek itu. Workflow ini mendukung dua mode.

## Mode 1: instance FreeLLMAPI remote (disarankan)

Pakai ini bila kamu sudah menjalankan FreeLLMAPI di server/VPS sendiri.

Set di **Settings -> Secrets and variables -> Actions**:

| Nama | Jenis | Isi |
| --- | --- | --- |
| `FREELLMAPI_BASE_URL` | Variable (atau secret) | `https://freellmapi.contoh.com/v1` (atau origin tanpa `/v1`, workflow menambahkannya) |
| `FREELLMAPI_API_KEY` | Secret | Unified key dari dashboard FreeLLMAPI (Keys page) |

Workflow akan memverifikasi `GET /v1/models` sebelum menjalankan agent.

## Mode 2: FreeLLMAPI self-hosted di runner

Pakai ini bila kamu tidak punya server FreeLLMAPI. Workflow akan menjalankan
image `ghcr.io/tashfeenahmed/freellmapi:latest` di background pada
`127.0.0.1:3001`, membuat admin sementara, lalu mengambil unified key lewat
API dashboard.

Biarkan `FREELLMAPI_BASE_URL` kosong, dan set:

| Nama | Jenis | Isi |
| --- | --- | --- |
| `FREELLMAPI_CONFIG_JSON` | Secret | Config deklaratif FreeLLMAPI berisi `keys`, `models`, dan/atau `customProviders` |

Contoh dengan beberapa provider key:

```json
{
  "keys": [
    { "platform": "groq", "key": "gsk_...", "label": "ci" },
    { "platform": "google", "key": "AIza...", "label": "ci" }
  ],
  "models": [
    {
      "platform": "groq",
      "modelId": "llama-3.3-70b-versatile",
      "supportsTools": true,
      "fallbackEnabled": true
    },
    {
      "platform": "google",
      "modelId": "gemini-2.5-flash",
      "supportsTools": true,
      "fallbackEnabled": true
    }
  ],
  "routing": { "strategy": "balanced" }
}
```

Contoh dengan satu endpoint OpenAI-compatible:

```json
{
  "customProviders": [
    {
      "baseUrl": "https://api.contoh.com/v1",
      "apiKey": "sk-...",
      "label": "ci",
      "models": [
        { "model": "nama-model", "displayName": "Model CI", "supportsTools": true, "fallbackEnabled": true }
      ]
    }
  ],
  "routing": { "strategy": "balanced" }
}
```

`admin` tidak perlu ditulis; workflow menambahkannya otomatis. Pastikan minimal
ada satu model dengan `supportsTools: true` dan `fallbackEnabled: true`, karena
OpenCode membutuhkan tool calling.

## Model OpenCode

Default workflow memakai `freellmapi/auto`. Untuk memilih model tertentu,
buat repository variable:

| Nama | Contoh |
| --- | --- |
| `OPENCODE_MODEL_ID` | `gemini-2.5-flash`, `llama-3.3-70b-versatile`, atau `auto:smart` |

Nilai itu harus ada di katalog FreeLLMAPI. Model `auto` paling aman karena
router memilih model yang siap dipakai.

## Menjalankan workflow

Manual: **Actions -> OpenCode Scraper Developer -> Run workflow**.

- `with_emulator`: boot Android emulator (default: tidak).
- `test_emulator_only`: hanya boot & verifikasi emulator, agent dilewati.

Otomatis: push perubahan `prompt.md` ke branch `main`. Pada trigger push,
emulator Android ikut boot.

Dari CLI:

```bash
gh workflow run opencode.yml -f with_emulator=true
gh run watch
```

## Artifact

| Artifact | Isi |
| --- | --- |
| `opencode-output-<sha>-<attempt>` | `ai-response-recap.txt`, semua file yang diubah/dibuat, dan `deleted_files.txt` |
| `opencode-recovery-<sha>-<attempt>` | log attempt, event JSON OpenCode, checkpoint worktree, database sesi, log FreeLLMAPI, dan diagnostik emulator |

## Catatan

- OpenCode dipasang dari npm `opencode-ai` dan dipin ke versi di
  `OPENCODE_CLI_VERSION` (default `1.19.6`).
- `FREELLMAPI_CONFIG_JSON` hanya diberikan ke step gateway, tidak diwariskan ke
  step agent. Unified key tetap terlihat oleh agent karena dipakai OpenCode,
  ditulis ke file `0600` di `$RUNNER_TEMP`, dan di-mask di log.
- Pada mode self-hosted, agent berjalan di runner yang sama dan punya akses
  shell/Docker. Pakai key free-tier khusus CI dan jangan pakai kredensial
  produksi.
- Batas ukuran satu secret GitHub adalah 48 KB. Untuk konfigurasi sangat besar,
  pakai instance remote dan simpan konfigurasi di server FreeLLMAPI.
- Free tier tunduk pada rate limit dan ToS masing-masing provider. Jangan
  memakai workflow ini untuk bypass kuota atau proteksi berbayar.
- Runner GitHub memakai IP publik; sebagian provider free tier bisa menolak
  atau membatasi request dari IP tersebut.
