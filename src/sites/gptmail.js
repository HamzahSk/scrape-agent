/**
 * Adapter registry untuk toolkit temporary mail GPTMail (mail.chatgpt.org.uk).
 *
 *   node src/index.js gptmail --action domains
 *   node src/index.js gptmail --name demo --domain swiftotter.cyou
 *   node src/index.js gptmail --input "demo@swiftotter.cyou"
 *   node src/index.js gptmail --action stream --input "demo@swiftotter.cyou" --duration 60000
 *   node src/index.js gptmail --action read --input "demo@x.cyou" --id <email-id>
 *   node src/index.js gptmail --action clear --input "demo@x.cyou"
 *
 * Alamat lengkap (--input atau --name + --domain) dipakai apa adanya; tanpa keduanya
 * scraper membuat alamat acak dari domain publik yang aktif. API key opsional lewat
 * --api-key atau env GPTMAIL_API_KEY.
 */
import { GptMailError, gptmailToolkit } from '../../scrapers/gptmail-toolkit.js';

const ACTIONS = new Set(['inbox', 'generate', 'domains', 'stream', 'read', 'delete', 'clear', 'stats', 'identity']);

export default {
  name: 'gptmail',
  kind: 'web',
  target: 'https://mail.chatgpt.org.uk/',
  /** @param {{ input?: string, options?: Record<string, any> }} ctx */
  async run(ctx) {
    const options = ctx.options ?? {};
    const action = options.action ? String(options.action) : 'inbox';
    if (!ACTIONS.has(action)) {
      throw new GptMailError(
        `--action harus salah satu: ${[...ACTIONS].join(', ')}`,
        { code: 'GPTMAIL_BAD_INPUT', status: 400 },
      );
    }

    const email = ctx.input ?? options.input;
    const common = {
      action,
      fetchImpl: ctx.fetchImpl,
      baseUrl: ctx.baseUrl,
      email,
      address: options.address,
      name: options.name,
      domain: options.domain,
      subdomain: options.subdomain,
      apiKey: options.apiKey ?? process.env.GPTMAIL_API_KEY,
      token: options.token ?? process.env.GPTMAIL_INBOX_TOKEN,
      timeoutMs: options.timeout ? Number(options.timeout) : undefined,
      streamIdleMs: options['stream-idle'] ? Number(options['stream-idle']) : undefined,
    };

    if (action === 'read' || action === 'delete') {
      const id = options.id ?? ctx.input;
      if (!id) {
        throw new GptMailError('Aksi read/delete membutuhkan --id <email-id>', {
          code: 'GPTMAIL_BAD_INPUT',
          status: 400,
        });
      }
      return gptmailToolkit({ ...common, input: undefined, id: String(id) });
    }

    if (action === 'stream') {
      return gptmailToolkit({
        ...common,
        durationMs: options.duration ? Number(options.duration) : 60_000,
        maxEvents: options['max-events'] ? Number(options['max-events']) : 0,
      });
    }

    return gptmailToolkit(common);
  },
};
