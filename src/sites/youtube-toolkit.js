/**
 * Contoh scraper "kelas produksi": meniru pola youtube-toolkit.js.
 *
 * Alur:
 *   1. buka halaman tool, tangkap cookie + CSRF dari config JSON di HTML
 *   2. POST ke route analyze untuk metadata + daftar kualitas
 *   3. polling route progress (+ fallback resolve)
 *   4. opsional unduh berkas ke disk dengan batas ukuran
 *
 * Semua langkah memakai core/ (client, cookies, download) supaya bisa dites offline.
 */
import { createClient } from '../core/client.js';
import { downloadToFile } from '../core/download.js';
import { ScrapeError, apiError } from '../core/errors.js';
import { scrapeResult } from '../core/result.js';

const SITE_URL = 'https://youtubetoolkit.com';
const TOOL_URL = `${SITE_URL}/tools/video-downloader-1080p`;
const CONFIG_SCRIPT_ID = 'ytk-direct-downloader-config';
const VALID_HOSTS = new Set([
  'youtu.be',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

/**
 * Ambil blok konfigurasi JSON dari HTML halaman tool.
 * @param {string} html
 */
export function readPageConfig(html) {
  if (typeof html !== 'string' || html.length === 0) {
    throw new ScrapeError('HTML halaman kosong', { code: 'SCRAPE_BAD_HTML' });
  }
  const pattern = new RegExp(`<script\\b[^>]*\\bid=["']${CONFIG_SCRIPT_ID}["'][^>]*>([\\s\\S]*?)<\\/script>`, 'i');
  const match = html.match(pattern);
  if (!match) {
    throw new ScrapeError('Konfigurasi downloader tidak ditemukan di halaman', { code: 'SCRAPE_CONFIG_MISSING' });
  }

  let config;
  try {
    config = JSON.parse(match[1]);
  } catch {
    throw new ScrapeError('Konfigurasi downloader bukan JSON valid', { code: 'SCRAPE_BAD_CONFIG' });
  }

  if (!config.csrf || !config.routes?.analyze || !config.routes?.progress) {
    throw new ScrapeError('Halaman tidak menyediakan CSRF token atau route API', { code: 'SCRAPE_BAD_CONFIG' });
  }
  return config;
}

/**
 * @param {string} value
 * @returns {string} URL ternormalisasi
 */
export function validateYoutubeUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new ScrapeError('URL video tidak valid', { code: 'SCRAPE_BAD_INPUT' });
  }
  if (!['http:', 'https:'].includes(url.protocol) || !VALID_HOSTS.has(url.hostname.toLowerCase())) {
    throw new ScrapeError('URL harus mengarah ke YouTube atau youtu.be', { code: 'SCRAPE_BAD_INPUT' });
  }
  return url.href;
}

/**
 * @param {string|number} quality mis. `1080`, `1080p`, `4k`, `video:720`
 */
export function qualityMode(quality) {
  const normalized = String(quality).trim().toLowerCase().replace(/p$/, '');
  if (/^video:(?:4k|\d{3,4})$/.test(normalized)) return normalized;
  if (normalized === '4k') return 'video:4k';
  if (/^(?:1440|1080|720|480|360|2160)$/.test(normalized)) {
    return `video:${normalized === '2160' ? '4k' : normalized}`;
  }
  throw new ScrapeError(`Kualitas video tidak didukung: ${quality}`, { code: 'SCRAPE_BAD_INPUT' });
}

/**
 * @param {string} title
 * @param {string} quality
 */
export function fileNameFor(title, quality) {
  const safeTitle =
    String(title || 'youtube-video')
      .normalize('NFKC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160) || 'youtube-video';
  return `${safeTitle} ${quality}.mp4`;
}

/**
 * @param {string} videoUrl
 * @param {object} [options]
 * @param {string} [options.quality]
 * @param {string} [options.downloadPath]
 * @param {number} [options.maxPolls]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxDownloadBytes]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function youtubeToolkit(videoUrl, options = {}) {
  const {
    quality = '1080',
    downloadPath,
    maxPolls = 30,
    pollIntervalMs = 3_000,
    timeoutMs = 30_000,
    maxDownloadBytes,
    signal,
    fetchImpl,
  } = options;

  const normalizedUrl = validateYoutubeUrl(videoUrl);
  const mode = qualityMode(quality);
  if (!Number.isInteger(maxPolls) || maxPolls < 1) throw new TypeError('maxPolls harus bilangan bulat positif');

  const client = createClient({ baseUrl: SITE_URL, timeoutMs, fetchImpl, signal });

  const page = await client.getText(TOOL_URL);
  const config = readPageConfig(page.data);
  client.useHeaders({
    origin: SITE_URL,
    referer: page.url || TOOL_URL,
    'x-csrf-token': config.csrf,
  });

  const downloadApi = config.tool?.download_api || 'video_fast';

  const analyzed = await client.postJson(config.routes.analyze, { url: normalizedUrl, download_api: downloadApi });
  const analysis = analyzed.data;
  if (!analysis?.success || !analysis.data?.video_id) {
    throw apiError(analysis, 'Video tidak bisa dianalisis');
  }

  const video = analysis.data;
  const videoOptions = video.video_options || [];
  const selected = videoOptions.find((option) => option.mode === mode);
  if (!selected) {
    const available = videoOptions.map((option) => String(option.mode).replace('video:', '')).join(', ');
    throw new ScrapeError(
      `Kualitas ${mode.replace('video:', '')} tidak tersedia${available ? `; tersedia: ${available}` : ''}`,
      { code: 'SCRAPE_QUALITY_UNAVAILABLE' },
    );
  }

  let progressUrl = null;
  let ready = null;

  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const progress = await client.postJson(config.routes.progress, {
      video_id: video.video_id,
      download_mode: mode,
      status_url: selected.status_url || null,
      progress_url: progressUrl,
    });

    if (!progress.data?.success) {
      const payload = progress.data;
      if (payload?.limit_reached) throw apiError(payload, 'Limit harian provider tercapai');
      if (!/not available/i.test(payload?.message || '') || !config.routes.resolve) {
        throw apiError(payload, 'Status unduhan tidak bisa dicek');
      }
      const resolved = await client.postJson(config.routes.resolve, {
        video_id: video.video_id,
        download_mode: mode,
        download_api: downloadApi,
        title: video.title || '',
        status_url: selected.status_url || '',
      });
      const result = resolved.data?.data || resolved.data;
      if (!resolved.data?.success || !result?.download_url || result.status === 'preparing') {
        throw apiError(resolved.data, result?.message || 'Provider belum menyiapkan unduhan');
      }
      ready = result;
      break;
    }

    progressUrl = progress.data.progress_url || progressUrl;
    if (progress.data.ready && progress.data.download_url) {
      ready = progress.data;
      break;
    }
    if (attempt + 1 < maxPolls && pollIntervalMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        if (signal) {
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason || new ScrapeError('Dibatalkan', { code: 'SCRAPE_ABORTED' }));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
  }

  if (!ready?.download_url) {
    throw new ScrapeError(`Kualitas ${mode.replace('video:', '')}p masih diproses setelah ${maxPolls} pengecekan`, {
      code: 'SCRAPE_NOT_READY',
    });
  }

  const result = {
    video_id: video.video_id,
    title: video.title || ready.file_name || null,
    channel_title: video.channel_title || null,
    thumbnail: video.thumbnail || null,
    duration: video.duration || null,
    duration_seconds: video.duration_seconds || null,
    quality: selected.mode,
    quality_label: selected.label,
    file_name: ready.file_name || fileNameFor(video.title, mode.replace('video:', '')),
    download_url: ready.download_url,
    available_qualities: videoOptions.map((option) => option.mode),
  };

  if (downloadPath) {
    result.file = await downloadToFile(ready.download_url, downloadPath, {
      maxBytes: maxDownloadBytes,
      signal,
      fetchImpl,
    });
  }

  return scrapeResult({ source: 'youtubetoolkit', message: 'Media berhasil diproses', result });
}

export default {
  name: 'youtube-toolkit',
  kind: 'web',
  target: TOOL_URL,
  /** @param {Record<string, any>} ctx */
  async run(ctx) {
    const videoUrl = ctx.input ?? ctx.options?.input ?? ctx.options?.url;
    if (!videoUrl) {
      throw new ScrapeError('Sertakan URL YouTube: node src/index.js youtube-toolkit --input <url>', {
        code: 'SCRAPE_BAD_INPUT',
      });
    }
    return youtubeToolkit(videoUrl, {
      quality: ctx.options?.quality,
      downloadPath: ctx.downloadPath,
      maxPolls: ctx.options?.maxPolls ? Number(ctx.options.maxPolls) : undefined,
      fetchImpl: ctx.fetchImpl,
    });
  },
};
