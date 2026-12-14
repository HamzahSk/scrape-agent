/**
 * Adapter registry untuk scraper standalone `melolo-toolkit.js`.
 * Logika inti tetap di `scrapers/melolo-toolkit.js` supaya satu file bisa
 * dipakai langsung di project Node.js 22 lain tanpa helper repo ini.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { MeloloError, meloloToolkit } from '../../scrapers/melolo-toolkit.js';

const TARGET = 'com.worldance.drama';

function parseSignedHeaders(options) {
   const raw = options['signed-headers'] ?? process.env.MELOLO_SIGNED_HEADERS;
   if (!raw) return null;
   if (typeof raw === 'object') return raw;
   try {
      const parsed = JSON.parse(String(raw));
      return parsed && typeof parsed === 'object' ? parsed : null;
   } catch (error) {
      throw new MeloloError('Nilai --signed-headers harus JSON objek.', {
         code: 'MELOLO_BAD_SIGNED_HEADERS',
         cause: error,
      });
   }
}

async function loadVideoModel(options) {
   const file = options['model-file'] ?? process.env.MELOLO_VIDEO_MODEL_FILE;
   if (!file) return null;
   const absolute = path.resolve(String(file));
   let payload;
   try {
      payload = JSON.parse(await readFile(absolute, 'utf8'));
   } catch (error) {
      throw new MeloloError(`Tidak bisa membaca file video_model: ${absolute}`, {
         code: 'MELOLO_BAD_MODEL_FILE',
         cause: error,
      });
   }
   if (payload?.data?.video_model) return payload.data.video_model;
   if (payload?.video_model) return payload.video_model;
   return payload;
}

export default {
   name: 'melolo',
   kind: 'android',
   target: TARGET,
   /**
    * @param {{ input?: string, options?: Record<string, any>, downloadPath?: string,
    *   fetchImpl?: typeof fetch, maxDownloadBytes?: number }} ctx
    */
   async run(ctx) {
      const options = ctx.options ?? {};
      const action = String(options.action ?? (ctx.input ? 'search' : 'categories')).trim().toLowerCase();
      const input = (ctx.input ?? '').trim();

      /** @type {Record<string, any>} */
      const target = {
         action,
         query: action === 'search' || action === 'suggest' ? input : undefined,
         seriesId: action === 'search' || action === 'suggest' ? undefined : input || undefined,
         vid: undefined,
         episode: options.episode ? Number(options.episode) : 1,
         quality: options.quality ?? options.format,
         limit: options.limit ? Number(options.limit) : undefined,
         signedHeaders: parseSignedHeaders(options) ?? undefined,
         videoModel: (await loadVideoModel(options)) ?? undefined,
         outputPath: ctx.downloadPath,
         maxDownloadBytes: ctx.maxDownloadBytes,
      };

      const runOptions = {
         timeoutMs: options.timeout ? Number(options.timeout) : undefined,
         downloadTimeoutMs: options['download-timeout'] ? Number(options['download-timeout']) : undefined,
         maxDownloadBytes: ctx.maxDownloadBytes ?? (options['max-download-bytes'] ? Number(options['max-download-bytes']) : undefined),
         quality: target.quality,
         signedHeaders: target.signedHeaders,
         videoModel: target.videoModel,
         outputPath: target.outputPath,
         fetchImpl: ctx.fetchImpl,
         downloadPath: ctx.downloadPath,
      };

      if ((action === 'stream' || action === 'download') && input && !target.videoModel) {
         try {
            return await meloloToolkit(target, runOptions);
         } catch (error) {
            // Input bisa berupa vid episode langsung; coba sekali lagi tanpa detail serial.
            if (error?.code === 'MELOLO_EMPTY_DETAIL' || error?.code === 'MELOLO_API_ERROR') {
               return meloloToolkit({ ...target, seriesId: undefined, vid: input }, runOptions);
            }
            throw error;
         }
      }

      return meloloToolkit(target, runOptions);
   },
};

export { meloloToolkit, MeloloError };
