/**
 * Adapter registry untuk ChatGPT web (chatgpt.com) dengan metode cookie.
 *
 * Cookie yang dipakai adalah sesi akun browser: ekspor Netscape dari
 * Cookie-Editor/DevTools, simpan di file yang tidak di-commit (mis.
 * `data/chatgpt-cookies.txt`), lalu jalankan:
 *
 *   node src/index.js chatgpt-web --cookie-file data/chatgpt-cookies.txt \
 *     --input "Halo" --json
 *
 * Logika jaringan ada di `scrapers/chatgpt-web-toolkit.js`.
 */
import {
   ChatGptWebError,
   ChatGptWebSession,
   chatgptWeb,
   createWebSession,
   streamChatWeb,
} from '../../scrapers/chatgpt-web-toolkit.js';

const ENV_COOKIE = 'CHATGPT_COOKIE';
const ENV_COOKIE_FILE = 'CHATGPT_COOKIE_FILE';

function listFiles(value) {
   if (!value) return [];
   return String(value)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
}

export default {
   name: 'chatgpt-web',
   kind: 'web',
   target: 'https://chatgpt.com',
   /**
    * @param {{
    *   input?: string,
    *   options?: Record<string, any>,
    *   downloadPath?: string,
    *   fetchImpl?: typeof fetch,
    * }} ctx
    */
   async run(ctx) {
      const options = ctx.options ?? {};
      const cookieFile = options['cookie-file'] ?? options.cookieFile ?? process.env[ENV_COOKIE_FILE];
      const cookieHeader = options.cookie ?? process.env[ENV_COOKIE];

      if (!cookieFile && !cookieHeader && !options['access-token']) {
         throw new ChatGptWebError(
            'Sesi web butuh cookie: --cookie-file <file Netscape>, --cookie "<nama>=<nilai>; ...", atau env CHATGPT_COOKIE_FILE / CHATGPT_COOKIE',
            { code: 'CHATGPT_WEB_COOKIE_MISSING' },
         );
      }

      const session = await ChatGptWebSession.load({
         cookieFile,
         cookies: cookieFile ? undefined : cookieHeader,
         accessToken: options['access-token'],
         conversationId: options.conversation,
         sessionFile: options['session-file'] ?? options.sessionFile,
         saveCookies: options['save-cookies'] !== false && Boolean(cookieFile),
         baseUrl: options.baseUrl,
         userAgent: options.userAgent,
         timeoutMs: options.timeout ? Number(options.timeout) : undefined,
         streamTimeoutMs: options.streamTimeout ? Number(options.streamTimeout) : undefined,
         fetchImpl: ctx.fetchImpl ?? options.fetchImpl,
      });

      const action = String(options.action ?? 'chat').toLowerCase();
      const prompt = ctx.input ?? options.input ?? options.prompt ?? '';
      const files = [...listFiles(options.file), ...listFiles(options.image)];

      let payload;
      try {
         switch (action) {
            case 'me':
            case 'profile':
               payload = {
                  status: 200,
                  success: true,
                  message: 'Profil akun berhasil diambil',
                  source: 'chatgpt-web',
                  result: await session.getProfile(),
               };
               break;
            case 'models':
               payload = await session.listModels();
               break;
            case 'conversations':
            case 'history':
               payload = await session.listConversations({ limit: options.limit, offset: options.page });
               break;
            case 'read':
               payload = await session.getConversation(options.conversation ?? ctx.input);
               break;
            case 'upload':
               if (files.length === 0) {
                  throw new ChatGptWebError('Aksi upload butuh --file <path>', { code: 'CHATGPT_WEB_BAD_INPUT' });
               }
               payload = await session.uploadFile(files[0], { useCase: options['use-case'] });
               break;
            case 'image':
            case 'generate-image':
               payload = await session.generateImage(prompt, {
                  model: options.model,
                  outputPath: options['image-out'] ?? ctx.downloadPath,
               });
               break;
            case 'edit-image':
               if (files.length === 0) {
                  throw new ChatGptWebError('Aksi edit-image butuh --image <path>', {
                     code: 'CHATGPT_WEB_BAD_INPUT',
                  });
               }
               payload = await session.editImage(prompt, files[0], {
                  model: options.model,
                  outputPath: options['image-out'] ?? ctx.downloadPath,
               });
               break;
            case 'chat':
            default:
               if (!prompt) {
                  throw new ChatGptWebError('Sertakan prompt: --input "Halo"', { code: 'CHATGPT_WEB_BAD_INPUT' });
               }
               payload =
                  files.length > 0
                     ? await session.chatWithFiles(prompt, files, {
                          model: options.model,
                          conversationId: options.conversation,
                          systemHints: options['web-search'] ? ['search'] : undefined,
                          onDelta: options.onDelta,
                       })
                     : await session.chat(prompt, {
                          model: options.model,
                          conversationId: options.conversation,
                          systemHints: options['web-search'] ? ['search'] : undefined,
                          onDelta: options.onDelta,
                       });
               break;
         }
         await session.save();
      } catch (error) {
         if (error instanceof ChatGptWebError) throw error;
         throw new ChatGptWebError(String(error?.message ?? error), { cause: error });
      }

      return payload;
   },
};

export { ChatGptWebError, ChatGptWebSession, chatgptWeb, createWebSession, streamChatWeb };
