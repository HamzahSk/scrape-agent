import assert from 'node:assert/strict';
import test from 'node:test';
import busuu, { cookieHeader, translate, submitBusuuExercise, submitBusuuFinished, fetchBusuuUserUuid } from '../src/sites/busuu.js';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const TRANSLATION_MAP = {
  str_title: { id: { value: 'Bahasa Inggris Lengkap' }, en: { value: 'Complete English' } },
  str_obj: { id: { value: 'Menggambarkan kepribadian' }, en: { value: 'Describing personality' } },
  str_phrase: { id: { value: 'Dia baik' }, en: { value: 'She is kind' } },
};

function mockFetch(calls) {
  return async (url, options) => {
    calls.push({ url: String(url), method: options.method, cookie: options.headers.cookie });
    const path = new URL(url).pathname;
    if (path === '/users/me') {
      return jsonResponse({
        status: 'ok',
        data: {
          uid: 123456789,
          email: 'rahasia@example.com',
          name: 'Nama Rahasia',
          access_token: 'token-rahasia',
          is_premium: false,
          exercises_done: 24,
          languages: {
            interface: 'id',
            learning_default: 'en',
            learning: { en: 'beginner', es: 'beginner' },
            spoken: { id: 'beginner' },
          },
        },
      });
    }
    if (path === '/api/courses-overview') {
      return jsonResponse({
        status: 'ok',
        data: {
          translation_map: TRANSLATION_MAP,
          overviews: [
            {
              language: 'en',
              last_accessed: 1797688154,
              structure: [
                { id: 'course_pack_en_complete', title: 'str_title', premium: false, default: true },
              ],
            },
            {
              language: 'fr',
              last_accessed: 0,
              structure: [
                { id: 'course_pack_fr_complete', title: 'str_title', premium: false, default: true },
              ],
            },
          ],
        },
      });
    }
    if (path === '/api/v2/progress/en') {
      return jsonResponse({
        progress: {
          en: {
            objective_done: { status: 1, component_class: 'objective', component_type: 'objective' },
            unit_done: { status: 1, component_class: 'unit', component_type: 'vocabulary' },
          },
        },
      });
    }
    if (path === '/api/course-pack/course_pack_en_complete') {
      return jsonResponse({
        status: 'ok',
        data: {
          translation_map: TRANSLATION_MAP,
          course_pack: {
            id: 'course_pack_en_complete',
            title: 'str_title',
            premium: false,
            default: true,
            structure: [
              {
                id: 'level_a2',
                class: 'level',
                level: 'a2',
                structure: [
                  {
                    id: 'objective_done',
                    type: 'objective',
                    premium: false,
                    content: { title: 'str_obj', description: 'str_obj', bucket: 3 },
                    structure: [{ id: 'unit_done', type: 'vocabulary', content: { title: 'str_obj' } }],
                  },
                  {
                    id: 'objective_next',
                    type: 'objective',
                    premium: false,
                    content: { title: 'str_obj', description: 'str_obj', bucket: 3 },
                    structure: [{ id: 'unit_next', type: 'vocabulary', content: { title: 'str_obj' } }],
                  },
                ],
              },
            ],
          },
        },
      });
    }
    if (path === '/api/v2/component/unit_next') {
      return jsonResponse({
        id: 'unit_next',
        class: 'unit',
        type: 'vocabulary',
        premium: false,
        points: 10,
        time_estimate: 180,
        content: { title: 'str_obj' },
        translation_map: TRANSLATION_MAP,
        entity_map: {
          entity_1: { phrase: 'str_phrase', keyphrase: 'str_phrase', image_urls: {} },
        },
        structure: [
          {
            id: 'activity_1',
            class: 'activity',
            type: 'mixed',
            structure: [
              {
                id: 'exercise_1',
                class: 'exercise',
                type: '26a_img',
                content: {
                  sentence: 'entity_1',
                  distractors: ['entity_1'],
                  instructions: 'Complete the sentence.',
                  correctAnswer: 'Penjelasan jawaban',
                },
              },
            ],
          },
        ],
      });
    }
    if (path === '/progress/completed_level') {
      return jsonResponse({ status: 'ok', data: { last_completed_level: 'a1' } });
    }
    if (path === '/api/users/progress/streak') {
      return jsonResponse({ status: 'ok', data: { streak: 3, latest_streak: 5, available_shields: 1 } });
    }
    if (path === '/api/grammar/progress') {
      return jsonResponse({ status: 'ok', data: [{ topic_id: 'topic_1', strength: 2, percentage: 63 }] });
    }
    if (path === '/study_plan/stats') {
      return jsonResponse({ status: 'ok', data: { en: { status: 'estimate' } } });
    }
    if (path === '/progress/users/123456789/completed-lessons') {
      return jsonResponse({
        lessons_completed_today: 1,
        unique_lessons_completed_today: 1,
        total_unique_lessons_completed: 188,
      });
    }
    return jsonResponse({ message: 'not found' }, 404);
  };
}

test('cookieHeader menerima header dan JSON', () => {
  assert.equal(cookieHeader('a=1; b=2'), 'a=1; b=2');
  assert.equal(
    cookieHeader(JSON.stringify([{ name: 'a', value: '1' }, { name: 'b', value: '2' }])),
    'a=1; b=2',
  );
  assert.equal(cookieHeader(''), '');
});

test('translate memilih bahasa antarmuka', () => {
  assert.equal(translate(TRANSLATION_MAP, 'str_title', 'id'), 'Bahasa Inggris Lengkap');
  assert.equal(translate(TRANSLATION_MAP, 'tidak-ada', 'id'), 'tidak-ada');
});

test('dashboard: kursus dimiliki + progress tanpa data pribadi', async () => {
  const calls = [];
  const result = await busuu.run({
    fetchImpl: mockFetch(calls),
    options: { action: 'dashboard', cookie: 'session=rahasia' },
  });
  assert.equal(result.ownedCourses.length, 1);
  assert.equal(result.ownedCourses[0].language, 'en');
  assert.equal(result.ownedCourses[0].packs[0].title, 'Bahasa Inggris Lengkap');
  assert.equal(result.progress.summary.completed, 2);
  assert.equal(result.progress.completedLessons.totalUnique, 188);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('123456789'));
  assert.ok(!serialized.includes('rahasia@example.com'));
  assert.ok(!serialized.includes('token-rahasia'));
  assert.ok(calls.every((call) => call.method === 'GET'));
  assert.ok(calls.every((call) => call.cookie === 'session=rahasia'));
});

test('curriculum menandai objective selesai dari progress', async () => {
  const result = await busuu.run({
    fetchImpl: mockFetch([]),
    options: { action: 'curriculum', cookie: 'session=x', level: 'a2' },
  });
  const [level] = result.curriculum.levels;
  assert.equal(level.totalObjectives, 2);
  assert.equal(level.completedObjectives, 1);
  assert.equal(level.objectives[1].unit.id, 'unit_next');
});

test('lesson mengambil objective berikutnya dan menyembunyikan jawaban default', async () => {
  const result = await busuu.run({
    fetchImpl: mockFetch([]),
    options: { action: 'lesson', cookie: 'session=x' },
  });
  assert.equal(result.lesson.objective.id, 'objective_next');
  assert.equal(result.lesson.unit.id, 'unit_next');
  assert.equal(result.lesson.exerciseCount, 1);
  const [exercise] = result.lesson.activities[0].exercises;
  assert.equal(exercise.content.sentence.phrase, 'Dia baik');
  assert.ok(!('correctAnswer' in exercise.content));
});

test('lesson dengan --answers menyertakan correctAnswer', async () => {
  const result = await busuu.run({
    fetchImpl: mockFetch([]),
    options: { action: 'learn', cookie: 'session=x', unit: 'unit_next', answers: true },
  });
  assert.equal(
    result.lesson.activities[0].exercises[0].content.correctAnswer,
    'Penjelasan jawaban',
  );
});

test('cookie kosong dan action salah ditolak', async () => {
  await assert.rejects(
    () => busuu.run({ fetchImpl: mockFetch([]), options: { action: 'dashboard', cookie: '' } }),
    /Cookie Busuu kosong/,
  );
  await assert.rejects(
    () => busuu.run({ fetchImpl: mockFetch([]), options: { action: 'submit', cookie: 'a=1' } }),
    /--action harus/,
  );
});

test('submit exercise mengirim viewed+graded+v3 sesuai payload probe', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
    return jsonResponse({ status: 'success' }, new URL(url).pathname === '/progress' ? 204 : 200);
  };
  const result = await submitBusuuExercise({
    cookie: 'session=x', fetchImpl,
    me: { uid: 123456789, interfaceLanguage: 'id' },
    userUuid: '00000000-0000-4000-8000-000000000000',
    language: 'en', courseId: 'course_pack_en_complete', packLevelId: 'level_a2_id_1234',
    objectiveId: 'objective_1', activityId: 'activity_1',
    exercise: { id: 'exercise_1', type: '26a_img' },
    order: 2, sessionId: 'session-uuid', passed: false, inputText: 'the dentist',
  });
  assert.equal(result.passed, false);
  assert.deepEqual(calls.map((c) => c.path), ['/progress', '/progress', '/v3/progress']);
  assert.equal(calls[0].body.events[0].verb, 'viewed');
  assert.equal(calls[1].body.events[0].verb, 'graded');
  assert.equal(calls[1].body.events[0].score, -1);
  assert.equal(calls[1].body.events[0].params.input_text, 'the dentist');
  assert.equal(calls[1].body.uid, 123456789);
  const v3 = calls[2].body.events[0];
  assert.match(v3.transaction_id, /^[0-9a-f]{32}$/);
  assert.equal(v3.learning_item_details.passed, false);
  assert.equal(v3.learning_item_details.pack_level_id, 'level_a2_id_1234');
});

test('submit finished + GraphQL uuid', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
    if (new URL(url).pathname === '/graphql') return jsonResponse({ data: { me: { id: 'uuid-36' } } });
    return jsonResponse(null, 204);
  };
  assert.equal(await fetchBusuuUserUuid({ cookie: 'session=x', fetchImpl }), 'uuid-36');
  await submitBusuuFinished({
    cookie: 'session=x', fetchImpl,
    me: { uid: 1, interfaceLanguage: 'id' }, language: 'en',
    objectiveId: 'objective_1', unitId: 'unit_1', unitType: 'grammar',
    activityId: 'activity_1', totalAttempts: 9, successfulAttempts: 7,
  });
  const finished = calls.filter((c) => c.path === '/progress').map((c) => c.body.events[0]);
  assert.deepEqual(finished.map((e) => e.class), ['objective', 'unit', 'activity']);
  assert.ok(finished.every((e) => e.verb === 'finished' && e.passed));
  assert.equal(finished[2].successful_attempts, 7);
});
