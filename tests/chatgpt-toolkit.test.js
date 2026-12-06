import assert from 'node:assert/strict';
import test from 'node:test';

import {
   ChatGptError,
   SseParser,
   chatgptToolkit,
   createChatSession,
   streamChat,
} from '../scrapers/chatgpt-toolkit.js';
import chatgpt from '../src/sites/chatgpt.js';

const FIRST_CONVERSATION_ID = 'conversation-test-1';
const SECOND_CONVERSATION_ID = 'conversation-test-2';
const FIRST_ASSISTANT_ID = 'assistant-test-1';
const SECOND_ASSISTANT_ID = 'assistant-test-2';

function jsonResponse(data, { status = 200, cookies = [] } = {}) {
   const headers = new Headers({ 'content-type': 'application/json' });
   for (const cookie of cookies) headers.append('set-cookie', cookie);
   return new Response(JSON.stringify(data), { status, headers });
}

function sseResponse({ conversationId, assistantId, deltas }) {
   const assistant = {
      id: assistantId,
      author: { role: 'assistant' },
      content: { content_type: 'text', parts: [''] },
      status: 'in_progress',
      metadata: {},
   };
   const blocks = [
      'event: delta_encoding\ndata: "v1"',
      `data: ${JSON.stringify({ type: 'resume_conversation_token', conversation_id: conversationId })}`,
      `event: delta\ndata: ${JSON.stringify({ p: '', o: 'add', v: { message: assistant, conversation_id: conversationId } })}`,
      ...deltas.map(
         (delta) =>
            `event: delta\ndata: ${JSON.stringify({
               o: 'patch',
               v: [{ p: '/message/content/parts/0', o: 'append', v: delta }],
            })}`,
      ),
      `data: ${JSON.stringify({ type: 'server_ste_metadata', metadata: { plan_type: 'guest', model_slug: 'gpt-test' } })}`,
      `data: ${JSON.stringify({ type: 'message_stream_complete', conversation_id: conversationId })}`,
      'data: [DONE]',
   ];
   return new Response(`${blocks.join('\n\n')}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
   });
}

function createAnonymousFetch() {
   const calls = [];
   let conversations = 0;
   const fetchImpl = async (input, init = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path: url.pathname, headers: init.headers, body, method: init.method });

      switch (url.pathname) {
         case '/backend-api/me':
            return jsonResponse({ id: 'ua-test-device', plan_type: 'guest' }, { cookies: ['__cf_bm=cf-test; Path=/'] });
         case '/backend-anon/sentinel/chat-requirements':
            return jsonResponse({ token: 'fake-sentinel-token', expire_after: 540 }, { cookies: ['oai-sc=sc-test; Path=/'] });
         case '/backend-anon/conversation/init':
            return jsonResponse({ success: true });
         case '/backend-anon/f/conversation/prepare':
            return jsonResponse({ status: 'OK' });
         case '/backend-anon/f/conversation': {
            conversations += 1;
            if (conversations === 1) {
               return sseResponse({
                  conversationId: FIRST_CONVERSATION_ID,
                  assistantId: FIRST_ASSISTANT_ID,
                  deltas: ['Halo', ' dunia'],
               });
            }
            return sseResponse({
               conversationId: FIRST_CONVERSATION_ID,
               assistantId: SECOND_ASSISTANT_ID,
               deltas: ['Lanjutan', ' jawaban'],
            });
         }
         default:
            throw new Error(`Endpoint tak terduga: ${url.pathname}`);
      }
   };

   return { fetchImpl, calls, conversationCalls: () => conversations };
}

function sessionOptions(fetchImpl) {
   return {
      fetchImpl,
      deviceId: 'device-test',
      clientSessionId: 'client-session-test',
      clientSessionStartTs: 1_700_000_000_000,
      timezone: 'Etc/UTC',
      timezoneOffsetMin: 0,
      retries: 0,
   };
}

function callsFor(calls, path) {
   return calls.filter((call) => call.path === path);
}

test('SseParser merakit event yang datang dalam potongan kecil', () => {
   const parser = new SseParser();
   const first = [...parser.push('event: delta\r\ndata: {"v":')];
   const second = [...parser.push('[{"p":"/x","o":"add"}]}\n\n')];

   assert.deepEqual(first, []);
   assert.deepEqual(second, [{ event: 'delta', data: '{"v":[{"p":"/x","o":"add"}]}' }]);
});

test('chatgptToolkit memakai alur anonim, cookie, header, dan agregasi SSE', async () => {
   const { fetchImpl, calls } = createAnonymousFetch();
   const deltas = [];
   const envelope = await chatgptToolkit('Sebutkan dua kata', {
      ...sessionOptions(fetchImpl),
      onDelta: (event) => deltas.push(event.text),
   });

   assert.equal(envelope.success, true);
   assert.equal(envelope.source, 'chatgpt-android-anon');
   assert.equal(envelope.result.text, 'Halo dunia');
   assert.equal(envelope.result.conversation_id, FIRST_CONVERSATION_ID);
   assert.equal(envelope.result.message_id, FIRST_ASSISTANT_ID);
   assert.equal(envelope.result.model_slug, 'gpt-test');
   assert.equal(envelope.result.plan_type, 'guest');
   assert.equal(envelope.result.chunks, 2);
   assert.deepEqual(deltas, ['Halo', ' dunia']);

   const paths = calls.map((call) => call.path);
   assert.deepEqual(paths, [
      '/backend-api/me',
      '/backend-anon/sentinel/chat-requirements',
      '/backend-anon/conversation/init',
      '/backend-anon/f/conversation/prepare',
      '/backend-anon/f/conversation',
   ]);

   assert.match(calls[2].headers.cookie, /__cf_bm=cf-test/);
   assert.match(calls[2].headers.cookie, /oai-sc=sc-test/);
   assert.match(calls[4].headers.cookie, /oai-sc=sc-test/);

   for (const call of calls) {
      assert.equal(call.headers['x-openai-target-path'], call.path);
      assert.equal(call.headers['oai-device-id'], 'device-test');
      assert.match(call.headers['user-agent'], /^ChatGPT\//);
      assert.equal(
         call.headers['oai-client-session'],
         JSON.stringify({ client_session_id: 'client-session-test', client_session_start_ts: 1_700_000_000_000 }),
      );
   }

   const prepare = callsFor(calls, '/backend-anon/f/conversation/prepare')[0];
   const conversation = callsFor(calls, '/backend-anon/f/conversation')[0];
   assert.equal(prepare.headers['x-oai-turn-trace-id'], conversation.headers['x-oai-turn-trace-id']);
   assert.deepEqual(prepare.body.messages, []);
   assert.equal(conversation.body.messages[0].content.parts[0], 'Sebutkan dua kata');
});

test('ChatGptSession melanjutkan percakapan dengan conversation_id dan parent assistant', async () => {
   const { fetchImpl, calls } = createAnonymousFetch();
   const session = createChatSession(sessionOptions(fetchImpl));

   const first = await session.chat('Pertanyaan pertama');
   const second = await session.chat('Pertanyaan kedua');

   assert.equal(first.result.text, 'Halo dunia');
   assert.equal(second.result.text, 'Lanjutan jawaban');

   const initCalls = callsFor(calls, '/backend-anon/conversation/init');
   assert.deepEqual(initCalls[0].body, {});
   assert.deepEqual(initCalls[1].body, { conversation_id: FIRST_CONVERSATION_ID });

   const prepareCalls = callsFor(calls, '/backend-anon/f/conversation/prepare');
   assert.equal(prepareCalls[1].body.conversation_id, FIRST_CONVERSATION_ID);
   assert.equal(prepareCalls[1].body.parent_message_id, FIRST_ASSISTANT_ID);

   const conversationCalls = callsFor(calls, '/backend-anon/f/conversation');
   assert.equal(conversationCalls[1].body.conversation_id, FIRST_CONVERSATION_ID);
   assert.equal(conversationCalls[1].body.parent_message_id, FIRST_ASSISTANT_ID);
   assert.equal(conversationCalls[1].body.messages[0].content.parts[0], 'Pertanyaan kedua');
});

test('streamChat menghasilkan event delta dan done tanpa login', async () => {
   const { fetchImpl } = createAnonymousFetch();
   const events = [];
   for await (const event of streamChat('Halo', sessionOptions(fetchImpl))) events.push(event);

   assert.deepEqual(
      events.map((event) => event.type),
      ['delta', 'delta', 'done'],
   );
   assert.equal(events[0].text, 'Halo');
   assert.equal(events[1].full_text, 'Halo dunia');
   assert.equal(events[2].result.result.text, 'Halo dunia');
});

test('adapter src/sites/chatgpt.js memakai toolkit standalone', async () => {
   assert.equal(chatgpt.name, 'chatgpt');
   assert.equal(chatgpt.kind, 'android');
   assert.equal(chatgpt.target, 'com.openai.chatgpt');

   const { fetchImpl } = createAnonymousFetch();
   const envelope = await chatgpt.run({
      input: 'Prompt adapter',
      options: { model: 'auto' },
      fetchImpl,
   });
   assert.equal(envelope.source, 'chatgpt-android-anon');
   assert.equal(envelope.result.text, 'Halo dunia');

   await assert.rejects(
      () => chatgpt.run({ options: {} }),
      (error) => error instanceof ChatGptError && error.code === 'CHATGPT_BAD_INPUT',
   );
});
