/**
 * Adapter registry untuk scraper ChatGPT Android anonim.
 *
 * Logika jaringan berada di `scrapers/chatgpt-toolkit.js` supaya file tersebut
 * juga bisa dipakai langsung tanpa helper repo ini atau emulator Android.
 */
import {
   ChatGptError,
   chatgptToolkit,
   createChatSession,
   streamChat,
} from '../../scrapers/chatgpt-toolkit.js';

export default {
   name: 'chatgpt',
   kind: 'android',
   target: 'com.openai.chatgpt',
   /**
    * @param {{
    *   input?: string,
    *   options?: Record<string, any>,
    *   fetchImpl?: typeof fetch,
    * }} ctx
    */
   async run(ctx) {
      const prompt = ctx.input ?? ctx.options?.input ?? ctx.options?.prompt;
      if (!prompt) {
         throw new ChatGptError('Sertakan prompt: node src/index.js chatgpt --input "Halo"', {
            code: 'CHATGPT_BAD_INPUT',
         });
      }

      return chatgptToolkit(prompt, {
         model: ctx.options?.model,
         timeoutMs: ctx.options?.timeout ? Number(ctx.options.timeout) : undefined,
         streamTimeoutMs: ctx.options?.streamTimeout ? Number(ctx.options.streamTimeout) : undefined,
         retries: ctx.options?.retries == null ? undefined : Number(ctx.options.retries),
         deviceId: ctx.options?.deviceId,
         baseUrl: ctx.options?.baseUrl,
         userAgent: ctx.options?.userAgent,
         locale: ctx.options?.locale,
         session: ctx.options?.session,
         signal: ctx.options?.signal,
         onDelta: ctx.options?.onDelta,
         fetchImpl: ctx.fetchImpl ?? ctx.options?.fetchImpl,
      });
   },
};

export { ChatGptError, chatgptToolkit, createChatSession, streamChat };
