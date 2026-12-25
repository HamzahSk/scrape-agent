/**
 * Scraper Busuu read-only memakai cookie sesi pengguna sendiri.
 *
 * Cookie dari env BUSU_COOKIE (di GitHub Actions: repository secret) atau
 * opsi --cookie. Nilai cookie tidak pernah dicetak. Aksi scraper hanya GET:
 * dashboard, courses, progress, curriculum, lesson/learn. Fungsi
 * submitBusuuExercise/submitBusuuFinished (dipakai roccky_bot) mengirim
 * event progress jawaban yang dipilih pengguna; tidak mengubah kursus/setting.
 *
 * Endpoint terverifikasi via probe Chromium GitHub 2026-12-25:
 *   GET  /users/me
 *   GET  /api/courses-overview
 *   GET  /api/course-pack/<pack_id>
 *   GET  /api/v2/progress/<language>
 *   GET  /api/v2/component/<unit_id>
 *   GET  /progress/completed_level
 *   GET  /progress/users/<uid>/completed-lessons  (uid internal, tidak dioutput)
 *   GET  /api/users/progress/streak
 *   GET  /api/grammar/progress
 *   GET  /study_plan/stats
 *   POST /progress      event viewed/graded/finished (204)
 *   POST /v3/progress   event exercise selesai (200)
 *   POST /graphql       query { me { id } } untuk user_id UUID v3
 */
import { ScrapeError } from '../core/errors.js';

const API_BASE = 'https://api.busuu.com';
const ACTIONS = ['dashboard', 'courses', 'progress', 'curriculum', 'lesson', 'learn'];

/** Normalisasi cookie header / JSON Cookie-Editor / storageState jadi header. */
export function cookieHeader(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (text.startsWith('{') || text.startsWith('[')) {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.cookies;
    if (!Array.isArray(list)) throw new ScrapeError('JSON cookie tidak berisi array cookies', { code: 'BUSUU_BAD_COOKIE' });
    return list
      .filter((cookie) => cookie?.name)
      .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
      .join('; ');
  }
  return text;
}

/** Resolve string terjemahan Busuu (key str_* di translation_map). */
export function translate(map, key, interfaceLanguage = 'id') {
  if (typeof key !== 'string') return key ?? null;
  const entry = map?.[key];
  if (!entry) return key;
  return entry[interfaceLanguage]?.value || entry.id?.value || entry.en?.value || key;
}

function createBusuuClient({ cookie, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
  const header = cookieHeader(cookie);
  if (!header) {
    throw new ScrapeError(
      'Cookie Busuu kosong: isi env BUSU_COOKIE atau --cookie (jangan commit cookie)',
      { code: 'BUSUU_NO_COOKIE', status: 401 },
    );
  }
  async function get(pathname) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${API_BASE}${pathname}`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          cookie: header,
          origin: 'https://www.busuu.com',
          referer: 'https://www.busuu.com/dashboard',
          'user-agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        throw new ScrapeError(`Busuu HTTP ${response.status} dari ${pathname}`, {
          code: response.status === 401 || response.status === 403 ? 'BUSUU_UNAUTHORIZED' : 'BUSUU_HTTP_ERROR',
          status: response.status,
        });
      }
      return body;
    } catch (error) {
      if (error instanceof ScrapeError) throw error;
      throw new ScrapeError(`Gagal menghubungi Busuu ${pathname}: ${error?.message ?? error}`, {
        code: 'BUSUU_NETWORK_ERROR',
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  async function post(pathname, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${API_BASE}${pathname}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          cookie: header,
          origin: 'https://www.busuu.com',
          referer: 'https://www.busuu.com/dashboard',
          'user-agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        throw new ScrapeError(`Busuu HTTP ${response.status} dari ${pathname}`, {
          code: response.status === 401 || response.status === 403 ? 'BUSUU_UNAUTHORIZED' : 'BUSUU_HTTP_ERROR',
          status: response.status,
        });
      }
      return body;
    } catch (error) {
      if (error instanceof ScrapeError) throw error;
      throw new ScrapeError(`Gagal menghubungi Busuu ${pathname}: ${error?.message ?? error}`, {
        code: 'BUSUU_NETWORK_ERROR',
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return { get, post };
}

async function fetchMe(client) {
  const body = await client.get('/users/me');
  const data = body?.data ?? {};
  return {
    // uid hanya untuk endpoint internal, tidak pernah masuk output.
    uid: data.uid ?? null,
    isPremium: data.is_premium ?? null,
    exercisesDone: data.exercises_done ?? null,
    interfaceLanguage: data.languages?.interface ?? 'id',
    learningDefault: data.languages?.learning_default ?? null,
    learning: data.languages?.learning ?? {},
    spoken: data.languages?.spoken ?? {},
  };
}

function publicMe(me) {
  const { uid, ...rest } = me;
  return rest;
}

async function fetchCoursesOverview(client, me) {
  const body = await client.get('/api/courses-overview');
  const map = body?.data?.translation_map ?? {};
  const learning = new Set(Object.keys(me.learning ?? {}));
  return (body?.data?.overviews ?? []).map((overview) => ({
    language: overview.language,
    owned: learning.has(overview.language),
    fluency: me.learning?.[overview.language] ?? null,
    lastAccessed: overview.last_accessed || null,
    packs: (overview.structure ?? []).map((pack) => ({
      id: pack.id,
      title: translate(map, pack.title, me.interfaceLanguage),
      premium: pack.premium ?? null,
      default: pack.default ?? false,
      studyPlan: pack.study_plan ?? null,
      placementTest: pack.placement_test ?? null,
    })),
  }));
}

async function fetchProgressMap(client, language) {
  const body = await client.get(`/api/v2/progress/${encodeURIComponent(language)}`);
  return body?.progress?.[language] ?? {};
}

function summarizeProgress(progressMap) {
  const entries = Object.values(progressMap);
  const countBy = (key) =>
    entries.reduce((acc, item) => {
      const value = item?.[key] ?? 'null';
      acc[value] = (acc[value] ?? 0) + 1;
      return acc;
    }, {});
  return {
    entries: entries.length,
    completed: entries.filter((item) => item?.status === 1).length,
    byStatus: countBy('status'),
    byComponentType: countBy('component_type'),
    byComponentClass: countBy('component_class'),
  };
}

async function fetchProgress(client, me, language) {
  const [progressMap, completedLevel, streak, grammar, studyPlan, completedLessons] =
    await Promise.all([
      fetchProgressMap(client, language),
      client.get('/progress/completed_level').catch(() => null),
      client.get('/api/users/progress/streak').catch(() => null),
      client.get('/api/grammar/progress').catch(() => null),
      client.get('/study_plan/stats').catch(() => null),
      me.uid
        ? client.get(`/progress/users/${me.uid}/completed-lessons`).catch(() => null)
        : Promise.resolve(null),
    ]);
  return {
    language,
    summary: summarizeProgress(progressMap),
    completedLevel: completedLevel?.data ?? null,
    streak: streak?.data
      ? {
          streak: streak.data.streak ?? null,
          latestStreak: streak.data.latest_streak ?? null,
          availableShields: streak.data.available_shields ?? null,
        }
      : null,
    grammarTopics: Array.isArray(grammar?.data)
      ? grammar.data.map((topic) => ({
          topicId: topic.topic_id,
          strength: topic.strength ?? null,
          percentage: topic.percentage ?? null,
        }))
      : [],
    studyPlan: studyPlan?.data?.[language]
      ? { status: studyPlan.data[language].status ?? null }
      : null,
    completedLessons: completedLessons
      ? {
          today: completedLessons.lessons_completed_today ?? null,
          uniqueToday: completedLessons.unique_lessons_completed_today ?? null,
          totalUnique: completedLessons.total_unique_lessons_completed ?? null,
        }
      : null,
  };
}

async function fetchCurriculum(client, me, { language, course, level, limit }) {
  const packId = course || `course_pack_${language}_complete`;
  const [body, progressMap] = await Promise.all([
    client.get(`/api/course-pack/${encodeURIComponent(packId)}`),
    fetchProgressMap(client, language).catch(() => ({})),
  ]);
  const pack = body?.data?.course_pack ?? {};
  const map = body?.data?.translation_map ?? {};
  const levels = (pack.structure ?? [])
    .filter((item) => !level || item.level === level)
    .map((item) => {
      const objectives = (item.structure ?? []).map((objective) => {
        const unit = objective.structure?.[0] ?? null;
        return {
          id: objective.id,
          type: objective.type ?? null,
          title: translate(map, objective.content?.title, me.interfaceLanguage),
          description: translate(map, objective.content?.description, me.interfaceLanguage),
          bucket: objective.content?.bucket ?? null,
          premium: objective.premium ?? null,
          completed: progressMap[objective.id]?.status === 1,
          unit: unit
            ? {
                id: unit.id,
                type: unit.type ?? null,
                title: translate(map, unit.content?.title, me.interfaceLanguage),
                completed: progressMap[unit.id]?.status === 1,
              }
            : null,
        };
      });
      return {
        id: item.id ?? null,
        level: item.level,
        totalObjectives: objectives.length,
        completedObjectives: objectives.filter((objective) => objective.completed).length,
        objectives: limit ? objectives.slice(0, limit) : objectives,
      };
    });
  return {
    course: {
      id: pack.id ?? packId,
      title: translate(map, pack.title, me.interfaceLanguage),
      premium: pack.premium ?? null,
      default: pack.default ?? false,
    },
    language,
    levels,
  };
}

function resolveEntity(entityMap, translationMap, entityId, interfaceLanguage) {
  const entity = entityMap?.[entityId];
  if (!entity) return { id: entityId };
  return {
    id: entityId,
    phrase: translate(translationMap, entity.phrase, interfaceLanguage),
    keyphrase: translate(translationMap, entity.keyphrase, interfaceLanguage),
    image: entity.image_urls?.thumbnail_256 || entity.image || null,
  };
}

function resolveContentValue(value, body, interfaceLanguage) {
  if (typeof value === 'string') {
    if (value.startsWith('entity_')) {
      return resolveEntity(body.entity_map, body.translation_map, value, interfaceLanguage);
    }
    return translate(body.translation_map, value, interfaceLanguage);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveContentValue(item, body, interfaceLanguage));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveContentValue(item, body, interfaceLanguage),
      ]),
    );
  }
  return value;
}

async function fetchLesson(client, me, { language, course, unitId, answers }) {
  let objective = null;
  let resolvedUnitId = unitId;
  if (!resolvedUnitId) {
    const curriculum = await fetchCurriculum(client, me, { language, course });
    for (const level of curriculum.levels) {
      objective = level.objectives.find((item) => !item.completed && item.unit?.id) ?? null;
      if (objective) {
        objective = { ...objective, level: level.level };
        resolvedUnitId = objective.unit.id;
        break;
      }
    }
    if (!resolvedUnitId) {
      throw new ScrapeError('Tidak ada lesson berikutnya yang belum selesai', {
        code: 'BUSUU_NO_NEXT_LESSON',
      });
    }
  }
  const body = await client.get(`/api/v2/component/${encodeURIComponent(resolvedUnitId)}`);
  const activities = (body.structure ?? []).map((activity) => ({
    id: activity.id,
    type: activity.type ?? null,
    exercises: (activity.structure ?? []).map((exercise) => {
      const content = { ...(exercise.content ?? {}) };
      if (!answers) delete content.correctAnswer;
      return {
        id: exercise.id,
        type: exercise.type ?? null,
        content: resolveContentValue(content, body, me.interfaceLanguage),
      };
    }),
  }));
  return {
    language,
    objective,
    unit: {
      id: body.id ?? resolvedUnitId,
      type: body.type ?? null,
      title: translate(body.translation_map, body.content?.title, me.interfaceLanguage),
      premium: body.premium ?? null,
      points: body.points ?? null,
      timeEstimate: body.time_estimate ?? null,
    },
    activities,
    exerciseCount: activities.reduce((sum, activity) => sum + activity.exercises.length, 0),
    answersIncluded: Boolean(answers),
  };
}

const CLIENT_VERSION = '40.96.0';
const hex32 = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Submit satu exercise yang dijawab pengguna (event viewed+graded ke
 * POST /progress dan event selesai ke POST /v3/progress), meniru payload
 * web Busuu yang tertangkap probe 2026-12-25. `passed`/`inputText` adalah
 * jawaban pilihan pengguna, bukan jawaban otomatis.
 */
export async function submitBusuuExercise({ cookie, fetchImpl, timeoutMs, me, userUuid, language, courseId, packLevelId, objectiveId, activityId, activityType = 'mixed', exercise, order, sessionId, passed, inputText = null, entityId = null, startedAt }) {
  const client = createBusuuClient({ cookie, fetchImpl, timeoutMs });
  const now = Date.now();
  const gradable = passed !== null && passed !== undefined;
  const base = {
    platform: 'web',
    uid: String(me.uid),
    language,
    interface_language: me.interfaceLanguage ?? 'id',
    client_version: CLIENT_VERSION,
    session_id: sessionId,
    activity_id: activityId,
    exercise_id: exercise.id,
    exercise_type: exercise.type,
    grammar: Boolean(exercise.grammarTopicId),
    vocab: Boolean(entityId),
    session_order: order,
  };
  const params = {
    source: 'course',
    activity_type: activityType,
    input_text: inputText,
    entity_id: entityId,
    skipped: false,
    grammar_topic_id: exercise.grammarTopicId ?? null,
  };
  await client.post('/progress', {
    events: [{ ...base, verb: 'viewed', ts: startedAt ?? now, score: 0, graded: false, params: { ...params, input_text: null } }],
    uid: me.uid,
  });
  if (gradable) {
    await client.post('/progress', {
      events: [{ ...base, verb: 'graded', ts: now, score: passed ? 1 : -1, graded: true, params }],
      uid: me.uid,
    });
  }
  await client.post('/v3/progress', {
    events: [{
      transaction_id: hex32(),
      user_id: userUuid,
      start_time: Math.floor((startedAt ?? now) / 1000),
      end_time: Math.floor(now / 1000),
      timestamp: Math.floor(now / 1000),
      platform: 'web',
      client_version: CLIENT_VERSION,
      learning_item_type: 'exercise',
      learning_item_id: exercise.id,
      learning_item_details: {
        interface_language: me.interfaceLanguage ?? 'id',
        course_language: language,
        exercise_type: exercise.type,
        gradable,
        ...(gradable ? { passed: Boolean(passed) } : {}),
        activity_id: activityId,
        objective_id: objectiveId,
        source: 'timeline',
        pack_level_id: packLevelId,
        learning_scope_type: 'course',
        learning_scope_id: courseId,
      },
    }],
  });
  return { submitted: true, gradable, passed: gradable ? Boolean(passed) : null };
}

/** Event finished objective/unit/activity ke POST /progress saat lesson tuntas. */
export async function submitBusuuFinished({ cookie, fetchImpl, timeoutMs, me, language, objectiveId, unitId, unitType, activityId, activityType = 'mixed', startedAt, totalAttempts, successfulAttempts }) {
  const client = createBusuuClient({ cookie, fetchImpl, timeoutMs });
  const now = Date.now();
  const common = { passed: true, verb: 'finished', end_time: now, language, interface_language: me.interfaceLanguage ?? 'id' };
  const events = [
    { id: objectiveId, class: 'objective', type: 'objective', ...common },
    { id: unitId, class: 'unit', type: unitType, ...common },
    {
      id: activityId, class: 'activity', type: activityType, ...common,
      start_time: startedAt ?? now, objective_id: objectiveId,
      total_attempts: totalAttempts, successful_attempts: successfulAttempts,
    },
  ];
  for (const event of events) await client.post('/progress', { events: [event], uid: me.uid });
  return { submitted: true };
}

/** UUID pengguna untuk user_id v3 (GraphQL me.id); internal, jangan dioutput. */
export async function fetchBusuuUserUuid({ cookie, fetchImpl, timeoutMs }) {
  const client = createBusuuClient({ cookie, fetchImpl, timeoutMs });
  const body = await client.post('/graphql', { query: 'query { me { id } }' });
  return body?.data?.me?.id ?? null;
}

export default {
  name: 'busuu',
  kind: 'web',
  target: 'https://www.busuu.com/dashboard',
  /**
   * @param {{ input?: string, fetchImpl?: typeof fetch, options?: Record<string, any> }} ctx
   */
  async run(ctx) {
    const options = ctx.options ?? {};
    const action = options.action ?? 'dashboard';
    if (!ACTIONS.includes(action)) {
      throw new ScrapeError(`--action harus salah satu: ${ACTIONS.join(', ')}`, {
        code: 'BUSUU_BAD_ACTION',
        status: 400,
      });
    }
    const client = createBusuuClient({
      cookie: options.cookie ?? process.env.BUSU_COOKIE,
      fetchImpl: ctx.fetchImpl ?? options.fetchImpl,
      timeoutMs: options.timeout ? Number(options.timeout) : undefined,
    });
    const me = await fetchMe(client);
    const language = options.language ?? me.learningDefault ?? 'en';
    const course = options.course ?? ctx.input ?? undefined;
    const limit = options.limit ? Number(options.limit) : undefined;

    if (action === 'dashboard') {
      const [courses, progress] = await Promise.all([
        fetchCoursesOverview(client, me),
        fetchProgress(client, me, language),
      ]);
      return {
        action,
        me: publicMe(me),
        ownedCourses: courses.filter((courseItem) => courseItem.owned),
        progress,
      };
    }
    if (action === 'courses') {
      const courses = await fetchCoursesOverview(client, me);
      return { action, me: publicMe(me), courses };
    }
    if (action === 'progress') {
      return { action, progress: await fetchProgress(client, me, language) };
    }
    if (action === 'curriculum') {
      return {
        action,
        curriculum: await fetchCurriculum(client, me, {
          language,
          course,
          level: options.level,
          limit,
        }),
      };
    }
    // lesson / learn
    return {
      action: 'lesson',
      lesson: await fetchLesson(client, me, {
        language,
        course,
        unitId: options.unit,
        answers: options.answers,
      }),
    };
  },
};
