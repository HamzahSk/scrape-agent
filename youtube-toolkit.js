import { open, rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SITE_URL = 'https://youtubetoolkit.com';
const TOOL_URL = `${SITE_URL}/tools/video-downloader-1080p`;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_POLL_INTERVAL = 3000;
const DEFAULT_MAX_POLLS = 30;
const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

function getCookiePairs(response) {
   if (typeof response.headers.getSetCookie === 'function') {
      return response.headers.getSetCookie();
   }

   const cookie = response.headers.get('set-cookie');
   return cookie ? [cookie] : [];
}

function updateCookies(cookies, response) {
   for (const cookie of getCookiePairs(response)) {
      const pair = cookie.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;

      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      if (value) cookies.set(name, value);
      else cookies.delete(name);
   }
}

function readPageConfig(html) {
   const match = html.match(/<script\b[^>]*\bid=["']ytk-direct-downloader-config["'][^>]*>([\s\S]*?)<\/script>/i);
   if (!match) throw new Error('YouTubeToolkit configuration was not found in the downloader page.');

   let config;
   try {
      config = JSON.parse(match[1]);
   } catch {
      throw new Error('Could not parse the downloader page configuration.');
   }

   if (!config.csrf || !config.routes?.analyze || !config.routes?.progress) {
      throw new Error('The downloader page did not provide the required CSRF token or API routes.');
   }
   return config;
}

function validateYoutubeUrl(value) {
   let url;
   try {
      url = new URL(value);
   } catch {
      throw new TypeError('Provide a valid YouTube video URL.');
   }

   const host = url.hostname.toLowerCase();
   const validHosts = new Set(['youtu.be', 'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
   if (!['http:', 'https:'].includes(url.protocol) || !validHosts.has(host)) {
      throw new TypeError('The URL must point to YouTube or youtu.be.');
   }
   return url.href;
}

function qualityMode(quality) {
   const normalized = String(quality).trim().toLowerCase().replace(/p$/, '');
   if (/^video:(?:4k|\d{3,4})$/.test(normalized)) return normalized;
   if (normalized === '4k') return 'video:4k';
   if (/^(?:1440|1080|720|480|360|2160)$/.test(normalized)) {
      return `video:${normalized === '2160' ? '4k' : normalized}`;
   }
   throw new TypeError(`Unsupported video quality: ${quality}`);
}

function apiError(data, fallback) {
   const message = data?.message || fallback;
   if (data?.limit_reached) {
      const error = new Error(message);
      error.code = 'YOUTUBETOOLKIT_DAILY_LIMIT';
      return error;
   }
   return new Error(message);
}

function fileNameFor(title, quality) {
   const safeTitle = String(title || 'youtube-video')
      .normalize('NFKC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160) || 'youtube-video';
   return `${safeTitle} ${quality}.mp4`;
}

async function saveMedia(downloadUrl, outputPath, { signal, maxDownloadBytes }) {
   const response = await fetch(downloadUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'video/mp4,application/octet-stream;q=0.9,*/*;q=0.5' },
      signal,
   });
   const contentType = (response.headers.get('content-type') || '').toLowerCase();
   if (!response.ok || !response.body || contentType.includes('text/html')) {
      await response.body?.cancel();
      throw new Error(`The prepared media URL returned HTTP ${response.status} (${contentType || 'unknown content type'}).`);
   }

   const maxBytes = maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
   if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      await response.body.cancel();
      throw new TypeError('maxDownloadBytes must be a positive finite number.');
   }

   let bytesWritten = 0;
   const file = await open(outputPath, 'wx');
   try {
      await pipeline(
         Readable.fromWeb(response.body),
         new Transform({
            transform(chunk, _encoding, callback) {
               bytesWritten += chunk.length;
               if (bytesWritten > maxBytes) {
                  callback(new Error(`The media exceeds the ${maxBytes}-byte download limit.`));
                  return;
               }
               callback(null, chunk);
            },
         }),
         file.createWriteStream(),
         { signal },
      );
   } catch (error) {
      await file.close().catch(() => {});
      await rm(outputPath, { force: true });
      throw error;
   }

   return { path: outputPath, bytes: bytesWritten, content_type: contentType };
}

/**
 * Scrape video metadata and prepare a YouTubeToolkit download link with Node's built-in fetch.
 * Pass outputPath to stream the media to disk after the provider marks it ready.
 */
export async function youtubeToolkit(videoUrl, options = {}) {
   const normalizedUrl = validateYoutubeUrl(videoUrl);
   const mode = qualityMode(options.quality ?? '1080');
   const timeoutMs = options.timeoutMs ?? 30_000;
   const signal = options.signal;
   const maxPolls = options.maxPolls ?? DEFAULT_MAX_POLLS;
   const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL;
   if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive finite number.');
   if (!Number.isInteger(maxPolls) || maxPolls < 1) throw new TypeError('maxPolls must be a positive integer.');
   if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) throw new TypeError('pollIntervalMs must be a nonnegative finite number.');
   const cookies = new Map();
   const pageResponse = await fetch(TOOL_URL, {
      headers: {
         'User-Agent': USER_AGENT,
         Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: signal ?? AbortSignal.timeout(timeoutMs),
   });
   if (!pageResponse.ok) throw new Error(`Could not open the YouTubeToolkit page (HTTP ${pageResponse.status}).`);

   updateCookies(cookies, pageResponse);
   const config = readPageConfig(await pageResponse.text());
   const referer = pageResponse.url || TOOL_URL;
   const apiHeaders = () => ({
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Origin: SITE_URL,
      Referer: referer,
      'X-CSRF-TOKEN': config.csrf,
      ...(cookies.size ? { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
   });

   async function postJson(route, body) {
      const endpoint = new URL(route, SITE_URL);
      if (endpoint.origin !== SITE_URL) throw new Error('The downloader page returned an unexpected API host.');

      const response = await fetch(endpoint, {
         method: 'POST',
         headers: apiHeaders(),
         body: JSON.stringify(body),
         signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
      updateCookies(cookies, response);

      let data;
      try {
         data = await response.json();
      } catch {
         throw new Error(`The YouTubeToolkit API returned an invalid JSON response (HTTP ${response.status}).`);
      }
      if (!response.ok) throw apiError(data, `YouTubeToolkit returned HTTP ${response.status}.`);
      return data;
   }

   const analyzed = await postJson(config.routes.analyze, {
      url: normalizedUrl,
      download_api: config.tool?.download_api || 'video_fast',
   });
   if (!analyzed.success || !analyzed.data?.video_id) {
      throw apiError(analyzed, 'The video could not be analyzed.');
   }

   const video = analyzed.data;
   const selected = (video.video_options || []).find(option => option.mode === mode);
   if (!selected) {
      const available = (video.video_options || []).map(option => option.mode.replace('video:', '')).join(', ');
      throw new Error(`Quality ${mode.replace('video:', '')} is unavailable for this video${available ? `; available: ${available}` : ''}.`);
   }

   let progressUrl = null;
   let ready = null;

   for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      const progress = await postJson(config.routes.progress, {
         video_id: video.video_id,
         download_mode: mode,
         status_url: selected.status_url || null,
         progress_url: progressUrl,
      });

      if (!progress.success) {
         if (progress.limit_reached) throw apiError(progress, 'YouTubeToolkit download limit reached.');
         if (!/not available/i.test(progress.message || '') || !config.routes.resolve) {
            throw apiError(progress, 'Could not check the download status.');
         }
         const resolved = await postJson(config.routes.resolve, {
            video_id: video.video_id,
            download_mode: mode,
            download_api: config.tool?.download_api || 'video_fast',
            title: video.title || '',
            status_url: selected.status_url || '',
         });
         const result = resolved.data || resolved;
         if (!resolved.success || !result.download_url || result.status === 'preparing') {
            throw apiError(resolved, result.message || 'The provider has not prepared the download yet.');
         }
         ready = result;
         break;
      }

      progressUrl = progress.progress_url || progressUrl;
      if (progress.ready && progress.download_url) {
         ready = progress;
         break;
      }
      if (attempt + 1 < maxPolls && pollIntervalMs > 0) {
         await new Promise((resolve, reject) => {
            let abort;
            const timer = setTimeout(() => {
               if (signal && abort) signal.removeEventListener('abort', abort);
               resolve();
            }, pollIntervalMs);
            if (signal) {
               abort = () => {
                  clearTimeout(timer);
                  signal.removeEventListener('abort', abort);
                  reject(signal.reason || new Error('The download was aborted.'));
               };
               if (signal.aborted) abort();
               else {
                  signal.addEventListener('abort', abort, { once: true });
               }
            }
         });
      }
   }

   if (!ready?.download_url) {
      throw new Error(`The ${mode.replace('video:', '')}p download is still processing after ${maxPolls} checks. Try again later.`);
   }

   const result = {
      status: 200,
      success: true,
      message: 'Media successfully processed',
      source: 'youtubetoolkit',
      result: {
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
         available_qualities: (video.video_options || []).map(option => option.mode),
      },
   };

   if (options.outputPath) {
      result.result.file = await saveMedia(ready.download_url, options.outputPath, {
         signal,
         maxDownloadBytes: options.maxDownloadBytes,
      });
   }

   return result;
}
