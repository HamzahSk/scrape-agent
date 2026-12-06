/**
 * Adapter registry untuk scraper standalone `snaptik-toolkit.js`.
 * Logika inti sengaja tidak diduplikasi supaya satu file tetap bisa dipakai
 * langsung di project lain tanpa Chromium maupun helper repo ini.
 */
import { SnaptikError, snaptikToolkit } from '../../scrapers/snaptik-toolkit.js';

const TOOL_URL = 'https://snaptik.fi/id/download-tiktok-video';

export default {
   name: 'snaptik',
   kind: 'web',
   target: TOOL_URL,
   /**
    * @param {{ input?: string, options?: Record<string, any>, downloadPath?: string, fetchImpl?: typeof fetch, maxDownloadBytes?: number }} ctx
    */
   async run(ctx) {
      const videoUrl = ctx.input ?? ctx.options?.input ?? ctx.options?.url;
      if (!videoUrl) {
         throw new SnaptikError('Sertakan URL TikTok: node src/index.js snaptik --input <url>', {
            code: 'SNAPTIK_BAD_INPUT',
         });
      }

      return snaptikToolkit(videoUrl, {
         format: ctx.options?.audio ? 'audio' : ctx.options?.format ?? ctx.options?.quality,
         timeoutMs: ctx.options?.timeout ? Number(ctx.options.timeout) : undefined,
         outputPath: ctx.downloadPath,
         maxDownloadBytes: ctx.maxDownloadBytes,
         fetchImpl: ctx.fetchImpl,
      });
   },
};

export { snaptikToolkit };
