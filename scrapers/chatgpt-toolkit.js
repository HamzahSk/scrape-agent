/**
 * ChatGPT Android anonymous chat — standalone, ESM, tanpa Chromium/login.
 *
 * Alur guest yang dipakai:
 *   GET  /backend-api/me
 *   POST /backend-anon/sentinel/chat-requirements
 *   POST /backend-anon/conversation/init
 *   POST /backend-anon/f/conversation/prepare
 *   POST /backend-anon/f/conversation  (SSE)
 *
 * Pemakaian:
 *   const hasil = await chatgptToolkit('Halo');
 *   for await (const event of streamChat('Halo')) console.log(event);
 *
 * Sesi menyimpan cookie `oai-sc` dan Cloudflare dari respons server. Endpoint ini
 * adalah jalur tamu resmi aplikasi dan tetap tunduk pada rate limit OpenAI.
 */
import { randomUUID } from 'node:crypto';

const DEFAULT_BASE_URL = 'https://android.chat.openai.com';
const DEFAULT_USER_AGENT = 'ChatGPT/1.2026.335 (Android 14; sdk_gphone64_x86_64; build 2633521)';
const DEFAULT_MODEL = 'auto';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 180_000;
const DEFAULT_RETRIES = 1;

export class ChatGptError extends Error {
   /**
    * @param {string} message
    * @param {{ code?: string, status?: number|null, cause?: unknown, details?: unknown }} [options]
    */
   constructor(message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = 'ChatGptError';
      this.code = options.code ?? 'CHATGPT_ERROR';
      this.status = options.status ?? null;
      this.details = options.details ?? null;
   }

   toJSON() {
      return { name: this.name, code: this.code, status: this.status, message: this.message };
   }
}

function sleep(ms) {
   return new Promise((resolve) => setTimeout(resolve, ms));
}

function positiveNumber(value, fallback, name) {
   if (value == null) return fallback;
   const number = Number(value);
   if (!Number.isFinite(number) || number <= 0) throw new TypeError(`${name} harus angka positif`);
   return number;
}

function nonnegativeInteger(value, fallback, name) {
   if (value == null) return fallback;
   if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} harus bilangan bulat >= 0`);
   return value;
}

function normalizeBaseUrl(value) {
   let url;
   try {
      url = new URL(value || DEFAULT_BASE_URL);
   } catch (error) {
      throw new TypeError(`baseUrl tidak valid: ${value}`);
   }
   if (url.protocol !== 'https:') throw new TypeError('baseUrl harus memakai HTTPS');
   return url;
}

function normalizePrompt(value) {
   if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ChatGptError('Prompt chat wajib diisi', { code: 'CHATGPT_BAD_INPUT' });
   }
   return value;
}

function makeAbortLease(parentSignal, timeoutMs, label) {
   const controller = new AbortController();
   let timedOut = false;
   let timer = null;

   const abortFromParent = () => {
      controller.abort(parentSignal?.reason instanceof Error ? parentSignal.reason : new ChatGptError('Chat dibatalkan', { code: 'CHATGPT_ABORTED' }));
   };

   if (parentSignal?.aborted) abortFromParent();
   else parentSignal?.addEventListener?.('abort', abortFromParent, { once: true });

   if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
         timedOut = true;
         controller.abort(new ChatGptError(`Timeout ${timeoutMs}ms: ${label}`, { code: 'CHATGPT_TIMEOUT' }));
      }, timeoutMs);
   }

   return {
      signal: controller.signal,
      timedOut: () => timedOut,
      cleanup() {
         if (timer) clearTimeout(timer);
         parentSignal?.removeEventListener?.('abort', abortFromParent);
      },
   };
}

function setCookiesFromResponse(response) {
   if (typeof response.headers?.getSetCookie === 'function') {
      return response.headers.getSetCookie();
   }
   const value = response.headers?.get?.('set-cookie');
   if (!value) return [];
   return value.split(/,(?=\s*[^;,=\s]+=)/g).map((item) => item.trim());
}

class CookieJar {
   constructor() {
      this.values = new Map();
   }

   update(response) {
      for (const raw of setCookiesFromResponse(response)) {
         const segments = raw.split(';');
         const pair = segments.shift()?.trim() ?? '';
         const separator = pair.indexOf('=');
         if (separator <= 0) continue;

         const name = pair.slice(0, separator).trim();
         const value = pair.slice(separator + 1).trim();
         const attributes = new Map(
            segments
               .map((segment) => segment.trim())
               .filter(Boolean)
               .map((segment) => {
                  const index = segment.indexOf('=');
                  return index < 0
                     ? [segment.toLowerCase(), '']
                     : [segment.slice(0, index).trim().toLowerCase(), segment.slice(index + 1).trim()];
               }),
         );

         const maxAge = Number(attributes.get('max-age'));
         if (Number.isFinite(maxAge) && maxAge <= 0) {
            this.values.delete(name);
            continue;
         }
         this.values.set(name, value);
      }
   }

   add(name, value) {
      if (name && value) this.values.set(name, value);
   }

   header() {
      return [...this.values].map(([name, value]) => `${name}=${value}`).join('; ');
   }

   get size() {
      return this.values.size;
   }

   toObject() {
      return Object.fromEntries(this.values);
   }
}

function errorMessageFromText(text, fallback) {
   const trimmed = String(text || '').trim();
   if (!trimmed) return fallback;
   try {
      const data = JSON.parse(trimmed);
      return data?.detail || data?.message || data?.error?.message || data?.error || fallback;
   } catch {
      return trimmed.slice(0, 500);
   }
}

function errorForResponse(response, text) {
   const message = errorMessageFromText(text, `ChatGPT API mengembalikan HTTP ${response.status}`);
   const lower = String(message).toLowerCase();
   const code = response.status === 429 || /rate limit|usage limit|too many requests/.test(lower)
      ? 'CHATGPT_LIMIT_REACHED'
      : response.status === 401 || response.status === 403
         ? 'CHATGPT_FORBIDDEN'
         : 'CHATGPT_HTTP_ERROR';
   return new ChatGptError(message, { code, status: response.status, details: { body: text?.slice?.(0, 1000) ?? null } });
}

function normalizeFetchError(error, label) {
   if (error instanceof ChatGptError) return error;
   if (error?.name === 'AbortError') {
      return new ChatGptError(`Permintaan dibatalkan/di-timeout: ${label}`, { code: 'CHATGPT_TIMEOUT', cause: error });
   }
   return new ChatGptError(`Gagal menghubungi ChatGPT: ${error?.message ?? error}`, { code: 'CHATGPT_NETWORK_ERROR', cause: error });
}

function isRetryableError(error) {
   if (error?.code === 'CHATGPT_TIMEOUT' || error?.code === 'CHATGPT_ABORTED') return false;
   if (error?.status == null) return error?.code === 'CHATGPT_NETWORK_ERROR';
   return error.status === 429 || error.status >= 500;
}

function retryAfterMs(response) {
   const raw = response.headers?.get?.('retry-after');
   if (!raw) return null;
   const seconds = Number(raw);
   if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
   const date = Date.parse(raw);
   return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function sessionDetails() {
   return {
      clientSessionId: randomUUID(),
      clientSessionStartTs: Date.now(),
   };
}

function contextualInfo() {
   return {
      is_dark_mode: false,
      screen_width: 411,
      screen_height: 914,
      page_width: 411,
      page_height: 914,
      pixel_ratio: 2.625,
   };
}

function prepareBody({ model, conversationId, parentMessageId, timezone, timezoneOffsetMin }) {
   return {
      ...(conversationId ? { conversation_id: conversationId, parent_message_id: parentMessageId } : {}),
      action: 'next',
      messages: [],
      model,
      history_and_training_disabled: false,
      fork_from_shared_post: false,
      enable_message_followups: false,
      force_use_sse: false,
      force_use_search: null,
      force_paragen: false,
      supported_encodings: ['v1'],
      supports_buffering: true,
      timezone,
      timezone_offset_min: timezoneOffsetMin,
      system_hints: [],
      is_onboarding_conversation: false,
      no_auth_ad_preferences: { personalization_enabled: true, history_enabled: true },
      client_prepare_dispatch: 'immediate',
      client_prepare_source: 'context_change',
      client_contextual_info: contextualInfo(),
   };
}

function userMessage(prompt) {
   return {
      id: randomUUID(),
      author: { role: 'user' },
      content: { parts: [prompt], content_type: 'text' },
      status: 'finished_successfully',
      recipient: 'all',
      metadata: {
         model_slug: 'auto',
         default_model_slug: 'auto',
         is_visually_hidden_from_conversation: false,
         exclude_after_next_user_message: false,
         content_references: [],
         search_result_groups: [],
         search_queries: [],
         submission_mode: 'manual_send',
         client_experience: 'classic',
         image_results: [],
         real_time_audio_has_video: false,
         system_hints: [],
         dictation: false,
         voice_mode_message: false,
         trigger_async_ux: false,
         writing_blocks: {},
      },
   };
}

function conversationBody({ prompt, model, conversationId, parentMessageId, timezone, timezoneOffsetMin }) {
   return {
      ...(conversationId ? { conversation_id: conversationId, parent_message_id: parentMessageId } : {}),
      action: 'next',
      messages: [userMessage(prompt)],
      model,
      history_and_training_disabled: false,
      fork_from_shared_post: false,
      enable_message_followups: true,
      force_use_sse: true,
      force_use_search: null,
      force_paragen: false,
      supported_encodings: ['v1'],
      supports_buffering: true,
      timezone,
      timezone_offset_min: timezoneOffsetMin,
      system_hints: [],
      is_onboarding_conversation: false,
      no_auth_ad_preferences: { personalization_enabled: true, history_enabled: true },
      ads_signals: { display_zoom_ratio: 1.0 },
      client_prepare_state: conversationId ? 'sent' : 'success',
      client_contextual_info: contextualInfo(),
      stream: true,
   };
}

export class SseParser {
   constructor() {
      this.buffer = '';
   }

   *push(chunk) {
      this.buffer += String(chunk).replace(/\r\n/g, '\n');
      let boundary = this.buffer.indexOf('\n\n');
      while (boundary >= 0) {
         const block = this.buffer.slice(0, boundary);
         this.buffer = this.buffer.slice(boundary + 2);
         const event = parseSseBlock(block);
         if (event) yield event;
         boundary = this.buffer.indexOf('\n\n');
      }
   }

   *flush() {
      const block = this.buffer.trim();
      this.buffer = '';
      if (!block) return;
      const event = parseSseBlock(block);
      if (event) yield event;
   }
}

function parseSseBlock(block) {
   let event = 'message';
   const data = [];
   for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith('data')) data.push(line.slice(4).replace(/^ /, ''));
   }
   if (data.length === 0) return null;
   return { event, data: data.join('\n') };
}

function textFromParts(parts) {
   if (!Array.isArray(parts)) return '';
   return parts
      .map((part) => {
         if (typeof part === 'string') return part;
         if (typeof part?.text === 'string') return part.text;
         return '';
      })
      .join('');
}

function assistantText(message) {
   return textFromParts(message?.content?.parts);
}

function setActiveAssistant(state, message, streamState) {
   if (!message?.id || message?.author?.role !== 'assistant') return;
   state.messages.set(message.id, message);
   state.activeAssistantId = message.id;
   state.activeAssistant = message;
   const text = assistantText(message);
   if (text) {
      state.text = text;
      streamState.lastText = text;
   }
}

function patchMessage(state, operations) {
   const message = state.activeAssistant;
   if (!message || !Array.isArray(operations)) return '';
   message.content ??= { content_type: 'text', parts: [''] };
   message.content.parts ??= [''];

   let delta = '';
   for (const operation of operations) {
      if (!operation || typeof operation !== 'object') continue;
      const path = String(operation.p ?? '');
      if (!path.startsWith('/message/content/parts')) continue;

      const match = path.match(/^\/message\/content\/parts\/(\d+)$/);
      const value = operation.v;
      if (match) {
         const index = Number(match[1]);
         const previous = typeof message.content.parts[index] === 'string' ? message.content.parts[index] : '';
         if (operation.o === 'append') {
            const append = typeof value === 'string' ? value : String(value ?? '');
            message.content.parts[index] = previous + append;
            delta += append;
         } else if (operation.o === 'replace' || operation.o === 'add') {
            message.content.parts[index] = typeof value === 'string' ? value : String(value ?? '');
         }
      } else if (path === '/message/content/parts' && Array.isArray(value)) {
         message.content.parts = value;
      }
   }

   if (delta) state.text += delta;
   return delta;
}

function processSseEvent(event, state) {
   if (!event?.data || event.data.trim() === '[DONE]') return '';
   let data;
   try {
      data = JSON.parse(event.data);
   } catch {
      return '';
   }
   if (!data || typeof data !== 'object') return '';

   if (data.conversation_id) state.conversationId = data.conversation_id;
   if (data.type === 'resume_conversation_token' && data.conversation_id) state.conversationId = data.conversation_id;
   if (data.type === 'title_generation' && data.title) state.title = data.title;
   if (data.type === 'server_ste_metadata' && data.metadata) state.serverMetadata = data.metadata;
   if (data.type === 'message_stream_complete') state.streamComplete = true;
   if (data.type === 'input_message' && data.conversation_id) state.conversationId = data.conversation_id;

   const value = data.v;
   if (value && typeof value === 'object' && value.message) {
      setActiveAssistant(state, value.message, state.streamState);
      return '';
   }
   if (Array.isArray(value)) {
      return patchMessage(state, value);
   }
   return '';
}

function finalizeStream(state, { model, response, startedAt, chunks }) {
   const message = state.activeAssistant ?? [...state.messages.values()].find((item) => item?.author?.role === 'assistant');
   const metadata = state.serverMetadata ?? message?.metadata ?? {};
   const text = assistantText(message) || state.text || '';
   if (!text) {
      throw new ChatGptError('Stream ChatGPT selesai tanpa teks asisten', {
         code: 'CHATGPT_EMPTY_RESPONSE',
         status: response.status,
         details: { conversationId: state.conversationId, messageId: message?.id ?? null },
      });
   }

   const result = {
      conversation_id: state.conversationId ?? null,
      message_id: message?.id ?? null,
      parent_message_id: message?.id ?? null,
      text,
      model,
      model_slug: metadata.model_slug || message?.metadata?.resolved_model_slug || null,
      default_model_slug: metadata.default_model_slug || message?.metadata?.default_model_slug || null,
      plan_type: metadata.plan_type || metadata.plan_type_bucket || 'guest',
      title: state.title || null,
      request_id: metadata.request_id || message?.metadata?.request_id || response.headers?.get?.('x-oai-request-id') || null,
      finish_reason: message?.metadata?.finish_details?.type || null,
      finish_details: message?.metadata?.finish_details || null,
      streamed: true,
      chunks,
      duration_ms: Date.now() - startedAt,
   };

   return {
      status: response.status,
      success: true,
      message: 'Chat anonim berhasil diproses',
      source: 'chatgpt-android-anon',
      result,
   };
}

export class ChatGptSession {
   constructor(options = {}) {
      this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
      if (typeof this.fetchImpl !== 'function') throw new TypeError('fetch tidak tersedia di runtime ini');
      this.baseUrl = normalizeBaseUrl(options.baseUrl);
      this.packageName = options.packageName ?? 'com.openai.chatgpt';
      this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
      this.locale = options.locale ?? 'en-US';
      this.deviceTier = options.deviceTier ?? 'lower_mid';
      this.deviceId = options.deviceId ?? randomUUID();
      const details = sessionDetails();
      this.clientSessionId = options.clientSessionId ?? details.clientSessionId;
      this.clientSessionStartTs = options.clientSessionStartTs ?? details.clientSessionStartTs;
      this.timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
      this.streamTimeoutMs = positiveNumber(options.streamTimeoutMs, DEFAULT_STREAM_TIMEOUT_MS, 'streamTimeoutMs');
      this.retries = nonnegativeInteger(options.retries, DEFAULT_RETRIES, 'retries');
      this.retryDelayMs = positiveNumber(options.retryDelayMs, 1000, 'retryDelayMs');
      this.timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'Etc/UTC';
      this.timezoneOffsetMin = Number.isFinite(options.timezoneOffsetMin)
         ? options.timezoneOffsetMin
         : new Date().getTimezoneOffset();
      this.cookies = new CookieJar();
      this.profile = null;
      this.sentinel = null;
      this.conversationId = options.conversationId ?? null;
      this.parentMessageId = options.parentMessageId ?? null;
      this.lastResult = null;
      this._initialized = false;
      this._models = null;
   }

   _sessionHeaders() {
      return {
         'oai-client-session': JSON.stringify({
            client_session_id: this.clientSessionId,
            client_session_start_ts: this.clientSessionStartTs,
         }),
      };
   }

   _headers(pathname, { accept = 'application/json', session = true } = {}) {
      return {
         'user-agent': this.userAgent,
         'oai-package-name': this.packageName,
         'x-openai-target-path': pathname,
         'oai-client-type': 'android',
         'oai-device-id': this.deviceId,
         'accept-language': `${this.locale},en;q=0.9`,
         'x-device-tier': this.deviceTier,
         accept,
         ...(session ? this._sessionHeaders() : {}),
         ...(this.cookies.size ? { cookie: this.cookies.header() } : {}),
      };
   }

   async _fetch(path, options = {}) {
      const url = new URL(path, this.baseUrl);
      if (url.origin !== this.baseUrl.origin) throw new ChatGptError('Endpoint ChatGPT tidak valid', { code: 'CHATGPT_BAD_URL' });
      const method = options.method ?? 'GET';
      const timeoutMs = positiveNumber(options.timeoutMs, this.timeoutMs, 'timeoutMs');
      const retries = nonnegativeInteger(options.retries, this.retries, 'retries');
      let lastError = null;

      for (let attempt = 0; attempt <= retries; attempt += 1) {
         const lease = makeAbortLease(options.signal, timeoutMs, `${method} ${url.pathname}`);
         try {
            const headers = {
               ...this._headers(url.pathname, { accept: options.accept, session: options.session }),
               ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
               ...options.headers,
            };
            const response = await this.fetchImpl(url, {
               method,
               headers,
               body: options.body === undefined ? undefined : JSON.stringify(options.body),
               redirect: 'follow',
               signal: lease.signal,
            });
            this.cookies.update(response);
            if (!response.ok) {
               const text = await response.text().catch(() => '');
               const error = errorForResponse(response, text);
               lease.cleanup();
               if (attempt < retries && isRetryableError(error)) {
                  await sleep(retryAfterMs(response) ?? this.retryDelayMs * (attempt + 1));
                  continue;
               }
               throw error;
            }
            return { response, lease };
         } catch (error) {
            lease.cleanup();
            lastError = normalizeFetchError(error, `${method} ${url.pathname}`);
            if (attempt >= retries || !isRetryableError(lastError)) throw lastError;
            await sleep(this.retryDelayMs * (attempt + 1));
         }
      }
      throw lastError;
   }

   async _json(path, options = {}) {
      const { response, lease } = await this._fetch(path, options);
      try {
         const text = await response.text();
         try {
            return { response, data: JSON.parse(text) };
         } catch (error) {
            throw new ChatGptError(`Respons JSON tidak valid dari ${path}`, {
               code: 'CHATGPT_BAD_JSON',
               status: response.status,
               cause: error,
               details: { body: text.slice(0, 1000) },
            });
         }
      } finally {
         lease.cleanup();
      }
   }

   async _initialize() {
      if (this._initialized) return this.profile;
      const { data } = await this._json('/backend-api/me', { accept: 'application/json' });
      this.profile = data;
      this._initialized = true;
      return data;
   }

   async getProfile() {
      await this._initialize();
      return this.profile;
   }

   async _chatRequirements() {
      const { data } = await this._json('/backend-anon/sentinel/chat-requirements', {
         method: 'POST',
         body: {},
         headers: { 'chatgpt-residency-region': 'no_constraint' },
      });
      this.sentinel = {
         token: data?.token ?? null,
         expire_after: data?.expire_after ?? null,
         expire_at: data?.expire_at ?? null,
      };
      return this.sentinel;
   }

   async _initializeConversation() {
      const body = this.conversationId ? { conversation_id: this.conversationId } : {};
      const { data } = await this._json('/backend-anon/conversation/init', {
         method: 'POST',
         body,
         headers: { 'chatgpt-residency-region': 'no_constraint' },
      });
      if (data?.conversation_id) this.conversationId = data.conversation_id;
      return data;
   }

   async _prepareConversation(model, turnTraceId) {
      const { data } = await this._json('/backend-anon/f/conversation/prepare', {
         method: 'POST',
         body: prepareBody({
            model,
            conversationId: this.conversationId,
            parentMessageId: this.parentMessageId,
            timezone: this.timezone,
            timezoneOffsetMin: this.timezoneOffsetMin,
         }),
         headers: {
            'chatgpt-residency-region': 'no_constraint',
            'oai-session-id': this.clientSessionId,
            'x-oai-convo-session-id': this.clientSessionId,
            'x-oai-turn-trace-id': turnTraceId,
            'x-oai-library-attachments-format': 'unified-v1',
            'oai-genui-client-actions': 'open_entity_detail,run_plugin_tool,run_action_plugin,open_chatgpt_plan_review',
         },
      });
      return data;
   }

   async getModels(options = {}) {
      if (this._models) return this._models;
      await this._initialize();
      const { data } = await this._json('/backend-anon/models?iim=false&supports_model_picker_upgrade_presets=true', {
         accept: 'application/json',
         signal: options.signal,
      });
      this._models = data;
      return data;
   }

   async listModels(options = {}) {
      const data = await this.getModels(options);
      return {
         status: 200,
         success: true,
         message: 'Daftar model anonim berhasil diambil',
         source: 'chatgpt-android-anon',
         result: {
            title: data?.title ?? null,
            default_model_slug: data?.default_model_slug ?? null,
            models: Array.isArray(data?.models)
               ? data.models.map((model) => ({
                    slug: model.slug,
                    title: model.title,
                    description: model.description ?? null,
                    max_tokens: model.max_tokens ?? null,
                    reasoning_type: model.reasoning_type ?? null,
                    enabled_tools: Array.isArray(model.enabled_tools) ? model.enabled_tools : [],
                 }))
               : [],
         },
      };
   }

   async *stream(prompt, options = {}) {
      const textPrompt = normalizePrompt(prompt);
      const model = options.model ?? DEFAULT_MODEL;
      const startedAt = Date.now();
      const turnTraceId = randomUUID();
      await this._initialize();
      await this._chatRequirements();
      await this._initializeConversation();
      await this._prepareConversation(model, turnTraceId);

      const { response, lease } = await this._fetch('/backend-anon/f/conversation', {
         method: 'POST',
         body: conversationBody({
            prompt: textPrompt,
            model,
            conversationId: this.conversationId,
            parentMessageId: this.parentMessageId,
            timezone: this.timezone,
            timezoneOffsetMin: this.timezoneOffsetMin,
         }),
         accept: 'text/event-stream,application/json',
         timeoutMs: options.streamTimeoutMs ?? this.streamTimeoutMs,
         retries: 0,
         signal: options.signal,
         headers: {
            'chatgpt-residency-region': 'no_constraint',
            'oai-session-id': this.clientSessionId,
            'x-oai-convo-session-id': this.clientSessionId,
            'x-oai-turn-trace-id': turnTraceId,
            'x-oai-library-attachments-format': 'unified-v1',
            'x-openai-beacon-google-auth': '2',
            'oai-genui-client-actions': 'open_entity_detail,run_plugin_tool,run_action_plugin,open_chatgpt_plan_review',
            'x-openai-web-sse-compression': 'gzip',
            'cache-control': 'no-cache',
            priority: 'u=0, i',
         },
      });

      const state = {
         conversationId: this.conversationId,
         messages: new Map(),
         activeAssistantId: null,
         activeAssistant: null,
         text: '',
         title: null,
         serverMetadata: null,
         streamComplete: false,
         streamState: { lastText: '' },
      };
      let chunks = 0;
      const parser = new SseParser();
      const decoder = new TextDecoder();

      try {
         if (!response.body) throw new ChatGptError('Respons stream ChatGPT kosong', { code: 'CHATGPT_EMPTY_STREAM' });
         for await (const bytes of response.body) {
            const text = decoder.decode(bytes, { stream: true });
            for (const event of parser.push(text)) {
               const delta = processSseEvent(event, state);
               if (delta) {
                  chunks += 1;
                  yield { type: 'delta', text: delta, full_text: state.text, conversation_id: state.conversationId };
               }
            }
         }
         const tail = decoder.decode();
         if (tail) {
            for (const event of parser.push(tail)) {
               const delta = processSseEvent(event, state);
               if (delta) {
                  chunks += 1;
                  yield { type: 'delta', text: delta, full_text: state.text, conversation_id: state.conversationId };
               }
            }
         }
         for (const event of parser.flush()) {
            const delta = processSseEvent(event, state);
            if (delta) {
               chunks += 1;
               yield { type: 'delta', text: delta, full_text: state.text, conversation_id: state.conversationId };
            }
         }

         const envelope = finalizeStream(state, { model, response, startedAt, chunks });
         this.conversationId = envelope.result.conversation_id;
         this.parentMessageId = envelope.result.message_id;
         this.lastResult = envelope;
         yield { type: 'done', result: envelope };
      } catch (error) {
         if (lease.timedOut()) {
            throw new ChatGptError(`Timeout stream ChatGPT setelah ${lease.timeoutMs ?? this.streamTimeoutMs}ms`, {
               code: 'CHATGPT_TIMEOUT',
               cause: error,
            });
         }
         throw normalizeFetchError(error, 'stream conversation');
      } finally {
         lease.cleanup();
      }
   }

   async chat(prompt, options = {}) {
      let envelope = null;
      for await (const event of this.stream(prompt, options)) {
         if (event.type === 'delta') await options.onDelta?.(event);
         else if (event.type === 'done') envelope = event.result;
      }
      if (!envelope) throw new ChatGptError('Stream ChatGPT selesai tanpa hasil', { code: 'CHATGPT_EMPTY_RESPONSE' });
      return envelope;
   }
}

export function createChatSession(options = {}) {
   return new ChatGptSession(options);
}

export async function chatgptToolkit(prompt, options = {}) {
   const session = options.session instanceof ChatGptSession ? options.session : createChatSession(options);
   return session.chat(prompt, options);
}

export async function* streamChat(prompt, options = {}) {
   const session = options.session instanceof ChatGptSession ? options.session : createChatSession(options);
   yield* session.stream(prompt, options);
}

export default chatgptToolkit;
export { chatgptToolkit as chatgpt };