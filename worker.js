// MyLife companion bot — Cloudflare Worker
// Telegram bot (task summaries, YouTube transcription) + MyLife web app backend + MCP server

import { threadsTick, threadsPublishTick, threadsDailyReport, threadsReportText, threadsStatus, threadsAcceptToken, threadsPublicStatus } from './threads/threads.js';
import { instagramTick, instagramDailyReport, instagramAcceptToken, instagramPublicStatus, instagramDebug } from './instagram/instagram.js';
import { youtubeTick, youtubeDailyReport, youtubeAcceptToken, youtubePublicStatus, youtubeDebug } from './youtube/youtube.js';
import { tiktokTick, tiktokDailyReport, tiktokAcceptKeys, tiktokConnect, tiktokCallback, tiktokPublicStatus, tiktokDebug } from './tiktok/tiktok.js';
import { handleGrokApi, handleGithubWebhook, handleGrokCallback, grokReplyQuestionId, submitGrokReply } from './grok/bridge.js';
import { deliverHirifyCards, handleHirifyCallback } from './hirify/telegram.js';
import { handleManualApplications } from './hirify/manual-applications.js';

// ── Constants ────────────────────────────────────────────────────────────────

const TZ_OFFSET = 3; // Moscow UTC+3

// ── KV helpers ────────────────────────────────────────────────────────────────

async function kget(env, key, def = null) {
  const val = await env.KV.get(key, 'json');
  return val ?? def;
}

async function kset(env, key, val, opts = {}) {
  await env.KV.put(key, JSON.stringify(val), opts);
}

// ── MyLife task diary ────────────────────────────────────────────────────────

const MYLIFE_GENERAL_PROJECT = 'general';

function mlDefaultPriorities() {
  return [
    { id: 'high', name: 'Высокий', color: '#F29AA3', order: 0 },
    { id: 'medium', name: 'Средний', color: '#F6D57A', order: 1 },
    { id: 'low', name: 'Низкий', color: '#A9D7B8', order: 2 },
  ];
}

function mlDefaultProjects() {
  return [{ id: MYLIFE_GENERAL_PROJECT, name: 'Общие', order: 0, createdAt: Date.now() }];
}

async function mlLoadAll(env) {
  const [tasks, projects, priorities, habits, extraLogs, focus, focusBlocks, recommendations, knowledge, commProfile, wins, activityDays, checkins] = await Promise.all([
    kget(env, 'mylife:tasks', []),
    kget(env, 'mylife:projects', null),
    kget(env, 'mylife:priorities', null),
    kget(env, 'mylife:habits', []),
    kget(env, 'mylife:extra-logs', []),
    kget(env, 'mylife:focus', {}),
    kget(env, 'mylife:focus-blocks', []),
    kget(env, 'mylife:recommendations', []),
    kget(env, 'mylife:knowledge', ''),
    kget(env, 'mylife:comm-profile', ''),
    kget(env, 'mylife:wins', []),
    kget(env, 'mylife:activity-days', []),
    kget(env, 'mylife:checkins', []),
  ]);
  let proj = projects;
  if (!proj) {
    proj = mlDefaultProjects();
    await kset(env, 'mylife:projects', proj);
  }
  let pri = priorities;
  if (!pri) {
    pri = mlDefaultPriorities();
    await kset(env, 'mylife:priorities', pri);
  }
  return {
    tasks, projects: proj, priorities: pri, habits, extraLogs, focus,
    focusBlocks, recommendations, knowledge, commProfile, wins, checkins,
    activityDays, streak: mlComputeStreak(activityDays),
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

// ── ARA exam trainer progress ───────────────────────────────────────────────
// The /ara page (public/ara/index.html) mirrors its localStorage state here so
// progress (checklist, quiz answers, mock-exam inputs, pasted data) follows the
// owner across devices. Single-user like MyLife: one KV key, the client's
// timestamp decides — an older write is rejected with 409.

const ARA_PROGRESS_KEY = 'ara:progress';
const ARA_PROGRESS_MAX_BYTES = 512 * 1024;

function handleAraProgress(request, env) {
  return handleSyncedProgress(request, env, ARA_PROGRESS_KEY);
}

// Shared by the ARA trainer and the German trainer (/deutsch, below).
async function handleSyncedProgress(request, env, key) {
  if (request.method === 'GET') {
    return jsonResponse(await kget(env, key, { state: null, updatedAt: 0 }));
  }
  if (request.method === 'PUT' || request.method === 'POST') {
    const text = await request.text();
    if (text.length > ARA_PROGRESS_MAX_BYTES) return jsonResponse({ error: 'payload too large' }, 413);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return jsonResponse({ error: 'invalid json' }, 400);
    }
    if (!body || !body.state || typeof body.state !== 'object' || Array.isArray(body.state) || !Number.isFinite(body.updatedAt)) {
      return jsonResponse({ error: 'expected {state, updatedAt}' }, 400);
    }
    const current = await kget(env, key, { updatedAt: 0 });
    if (body.updatedAt < (current.updatedAt || 0)) {
      return jsonResponse({ ok: false, stale: true, updatedAt: current.updatedAt }, 409);
    }
    await kset(env, key, { state: body.state, updatedAt: body.updatedAt });
    return jsonResponse({ ok: true, updatedAt: body.updatedAt });
  }
  return jsonResponse({ error: 'method not allowed' }, 405);
}

// ── German exam trainer (/deutsch) ──────────────────────────────────────────
// Static page in public/deutsch/; progress syncs through handleSyncedProgress
// under its own key. The "AI" button streams answers from /deutsch/api/ai as
// plain text: Claude (CLAUDE_API) first, Workers AI if Claude is unavailable.

const DEUTSCH_PROGRESS_KEY = 'deutsch:progress';
const DEUTSCH_CLAUDE_MODEL = 'claude-opus-5-5';
const DEUTSCH_FALLBACK_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/mistralai/mistral-small-3.1-24b-instruct'];
const DEUTSCH_PROBE_MODELS = [...DEUTSCH_FALLBACK_MODELS, '@cf/openai/gpt-oss-120b', '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/qwen/qwen3-30b-a3b-fp8', '@cf/google/gemma-3-12b-it'];

const DEUTSCH_SYSTEM = `You are the built-in tutor of a German exam trainer. The learner speaks English, is a near-complete beginner (target: pass an A1-level German exam in a few days) and needs fast, clear, encouraging help.

How to answer:
- Answer in English. Write German words and sentences in **bold**, and give the English translation right after, e.g. **Ich habe Hunger.** — I am hungry.
- Be short and concrete: a direct answer first, then at most 2–4 bullet points or a tiny table. No long essays unless asked.
- For a German word: article + plural for nouns (e.g. **der Tisch, die Tische**), a simple pronunciation hint for English speakers (e.g. "ts-VIE-bel"), 1–2 example sentences.
- For a sentence: translate it, then explain the grammar that matters (word order, case, verb ending) in beginner language.
- For grammar: one rule, one memory trick, 2–3 examples.
- When the learner selected something on the page ("Selected"), explain exactly that, using the page context. If it is an emoji picture, say what it shows and the German word for it.
- If the learner made a mistake in an exercise, say kindly why the right answer is right.
- When asked to quiz or practise, give 3–5 short questions and wait for answers; then correct them.
- Never invent rules. If something has exceptions, say so briefly. Use simple Markdown only (bold, lists, small tables).
- The app's answer key is always right. If the page context shows an exercise with "Correct answer: …", explain why exactly THAT answer is correct for the blank (look at the hints in the sentence, e.g. "früher", "gestern", the person, the case) and why the learner's answer is wrong. Never propose a different answer than the key, and never fill a blank with a word that is not among the options.
- Gaps written as "___" are blanks in an exercise, not missing text.`;

async function handleDeutschAi(request, env, ctx) {
  if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
  const body = await readJson(request);
  const raw = Array.isArray(body.messages) ? body.messages.slice(-16) : [];
  const messages = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 6000) }));
  while (messages.length && messages[0].role !== 'user') messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== 'user') return jsonResponse({ error: 'expected a user message' }, 400);
  const context = typeof body.context === 'string' ? body.context.slice(0, 3000) : '';
  // Diagnostics: force one Workers AI model (skips Claude) — only models from this list.
  const forced = DEUTSCH_PROBE_MODELS.includes(body.model) ? body.model : null;
  const system = context ? `${DEUTSCH_SYSTEM}\n\nWhat the learner currently sees in the app:\n${context}` : DEUTSCH_SYSTEM;

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const write = (t) => writer.write(enc.encode(t));

  const run = async () => {
    let sent = false;
    try {
      if (env.CLAUDE_API && !forced) {
        try {
          sent = await deutschStreamClaude(env, system, messages, (t) => { sent = true; return write(t); });
        } catch (e) {
          console.error('Deutsch AI: Claude failed, falling back to Workers AI:', e.message || e);
        }
      }
      if (!sent) {
        for (const model of forced ? [forced] : DEUTSCH_FALLBACK_MODELS) {
          try {
            sent = await deutschStreamWorkersAi(env, model, system, messages, (t) => { sent = true; return write(t); });
            if (sent) break;
          } catch (e) {
            console.error(`Deutsch AI: ${model} failed:`, e.message || e);
            if (sent) break;
          }
        }
      }
      if (!sent) await write('Sorry — the AI is not reachable right now. Please try again in a minute.');
    } finally {
      await writer.close();
    }
  };
  ctx.waitUntil(run());
  return new Response(readable, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Reads an SSE response body and calls onEvent(data) for each `data:` line.
async function deutschReadSse(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let obj;
      try {
        obj = JSON.parse(data);
      } catch {
        continue;
      }
      await onEvent(obj);
    }
  }
}

// Returns true once any text was streamed. Throws before the first token on
// HTTP errors (bad key, no credit) so the caller can fall back.
async function deutschStreamClaude(env, system, messages, emit) {
  const request = (withFallbacks) => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.CLAUDE_API,
      'anthropic-version': '2026-10-21',
      ...(withFallbacks ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
    },
    body: JSON.stringify({
      model: DEUTSCH_CLAUDE_MODEL,
      max_tokens: 4000,
      stream: true,
      output_config: { effort: 'low' },
      ...(withFallbacks ? { fallbacks: 'default' } : {}),
      system,
      messages,
    }),
  });
  let res = await request(true);
  // The refusal-fallback beta is optional — if the account rejects it, retry plain.
  if (res.status === 400) res = await request(false);
  if (!res.ok) throw new Error(`Claude HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  let any = false;
  await deutschReadSse(res, async (ev) => {
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
      any = true;
      await emit(ev.delta.text);
    } else if (ev.type === 'error') {
      throw new Error(`Claude stream error: ${ev.error?.message || 'unknown'}`);
    }
  });
  return any;
}

async function deutschStreamWorkersAi(env, model, system, messages, emit) {
  const stream = await env.AI.run(model, {
    messages: [{ role: 'system', content: system }, ...messages],
    stream: true,
    max_tokens: 1200,
    temperature: 0.3,
  });
  let any = false;
  await deutschReadSse(new Response(stream), async (ev) => {
    const t = ev.response ?? ev.choices?.[0]?.delta?.content ?? (ev.type === 'response.output_text.delta' ? ev.delta : undefined);
    if (typeof t === 'string' && t) {
      any = true;
      await emit(t);
    }
  });
  return any;
}

async function handleMylifeApi(request, env, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['mylife', 'api', resource, id?]
  const resource = parts[2];
  const id = parts[3];

  if (resource === 'data' && request.method === 'GET') {
    return jsonResponse(await mlLoadAll(env));
  }

  if (['life', 'trackers', 'moods', 'plans', 'manifesto'].includes(resource)) {
    const res = await handleLifeApi(request, env, resource, id);
    if (res) return res;
  }

  if (resource === 'tasks') {
    if (id === 'reorder' && request.method === 'POST') return mlReorderTasks(env, await readJson(request));
    if (request.method === 'POST') return mlCreateTask(env, await readJson(request));
    if (request.method === 'PATCH' && id) return mlUpdateTask(env, id, await readJson(request));
    if (request.method === 'DELETE' && id) return mlDeleteTask(env, id);
  }

  if (resource === 'priorities') {
    if (request.method === 'POST') return mlCreatePriority(env, await readJson(request));
    if (request.method === 'PATCH' && id) return mlUpdatePriority(env, id, await readJson(request));
    if (request.method === 'DELETE' && id) return mlDeletePriority(env, id);
  }

  if (resource === 'projects') {
    if (request.method === 'DELETE' && id) return mlDeleteProject(env, id);
  }

  if (resource === 'habits') {
    if (request.method === 'POST') return mlCreateHabit(env, await readJson(request));
    if (request.method === 'PATCH' && id) return mlUpdateHabit(env, id, await readJson(request));
    if (request.method === 'DELETE' && id) return mlDeleteHabit(env, id);
  }

  if (resource === 'extra-logs') {
    if (request.method === 'POST') return mlCreateExtraLog(env, await readJson(request));
    if (request.method === 'DELETE' && id) return mlDeleteExtraLog(env, id);
  }

  if (resource === 'status-log' && request.method === 'POST') {
    const body = await readJson(request);
    const result = await mlLogStatusEvent(env, body.statusType);
    if (!result) return jsonResponse({ error: 'invalid statusType' }, 400);
    return jsonResponse({ ...result, extraLogs: await kget(env, 'mylife:extra-logs', []) });
  }

  if (resource === 'focus') {
    if (request.method === 'POST') return mlSetFocusDay(env, await readJson(request));
    if (request.method === 'PATCH' && id) return mlUpdateFocusTask(env, id, await readJson(request));
  }

  if (resource === 'link-preview' && request.method === 'POST') {
    const body = await readJson(request);
    return mlLinkPreview(env, body.url);
  }

  if (resource === 'push') {
    if (id === 'vapid-key' && request.method === 'GET') {
      return env.VAPID_PRIVATE_JWK
        ? jsonResponse({ key: vapidPublicKeyRaw(env) })
        : jsonResponse({ error: 'push not configured' }, 503);
    }
    if (id === 'subscribe' && request.method === 'POST') return mlPushSubscribe(env, await readJson(request));
    if (id === 'unsubscribe' && request.method === 'POST') return mlPushUnsubscribe(env, await readJson(request));
    if (id === 'test' && request.method === 'GET') {
      const subs = await kget(env, 'mylife:push-subs', []);
      const results = [];
      for (const sub of subs) {
        let entry = { endpointHost: null, status: null, error: null };
        try {
          entry.endpointHost = new URL(sub.endpoint).host;
          const res = await sendWebPush(env, sub, {
            title: 'Тест уведомлений',
            body: 'Если видишь это — push работает 🎉',
            tag: 'mylife-test',
            url: '/mylife/',
          });
          entry.status = res.status;
          if (res.status >= 400) entry.error = await res.text().catch(() => null);
        } catch (e) {
          entry.error = e.message || String(e);
        }
        results.push(entry);
      }
      return jsonResponse({ ok: true, subscriptions: subs.length, results });
    }
  }

  return jsonResponse({ error: 'not found' }, 404);
}

async function mlCreateExtraLog(env, body) {
  const logs = await kget(env, 'mylife:extra-logs', []);
  const text = (body.text || '').trim();
  if (!text) return jsonResponse({ error: 'text required' }, 400);
  const entry = {
    id: crypto.randomUUID(),
    dateKey: /^\d{4}-\d{2}-\d{2}$/.test(body.dateKey || '') ? body.dateKey : new Date().toISOString().slice(0, 10),
    text,
    kind: body.kind === 'status' ? 'status' : null,
    statusType: STATUS_EVENTS[body.statusType] ? body.statusType : null,
    createdAt: Date.now(),
  };
  logs.push(entry);
  await kset(env, 'mylife:extra-logs', logs);
  return jsonResponse({ entry, extraLogs: logs });
}

async function mlDeleteExtraLog(env, id) {
  const logs = await kget(env, 'mylife:extra-logs', []);
  const next = logs.filter(l => l.id !== id);
  await kset(env, 'mylife:extra-logs', next);
  return jsonResponse({ extraLogs: next });
}

// ── Day status pings (started work / break / woke up / went to sleep) ──────────
// Not tasks — just timestamped markers, shown in the same Progress timeline as
// completed tasks and free-form notes, so the day's rhythm is visible at a glance.

const STATUS_EVENTS = {
  work_start: { emoji: '🟢', label: 'Начал работу' },
  break: { emoji: '☕', label: 'Ушёл отдыхать' },
  wake: { emoji: '🌅', label: 'Проснулся' },
  sleep: { emoji: '😴', label: 'Лёг спать' },
};

const STATUS_PATTERNS = [
  { statusType: 'work_start', re: /^(начал\s*(работу|работать)|приступ(ил|аю)|начинаю\s*работу|за работу)/i },
  { statusType: 'break', re: /^(ушел|ушёл|ушла|иду)?\s*(отдыхать|на перерыв|перерыв\b|отдых\b)/i },
  { statusType: 'wake', re: /^(проснул(ся|ась)|встал|встала|доброе утро)/i },
  { statusType: 'sleep', re: /^(лёг|лег|легла|пошел|пошёл|пошла|иду)?\s*спать|ложусь\s*спать|спокойной\s*ночи/i },
];

function detectStatusEvent(text) {
  const t = text.replace(/^[^\p{L}]+/u, '').trim();
  for (const p of STATUS_PATTERNS) {
    if (p.re.test(t)) return p.statusType;
  }
  return null;
}

function formatDuration(totalMinutes) {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${Math.max(m, 1)} мин`;
}

async function mlLogStatusEvent(env, statusType) {
  const meta = STATUS_EVENTS[statusType];
  if (!meta) return null;

  const logs = await kget(env, 'mylife:extra-logs', []);
  const prevStatus = [...logs].reverse().find(l => l.kind === 'status');
  const now = Date.now();

  const entry = {
    id: crypto.randomUUID(),
    dateKey: todayMSK(),
    text: `${meta.emoji} ${meta.label}`,
    kind: 'status',
    statusType,
    createdAt: now,
  };
  logs.push(entry);
  await kset(env, 'mylife:extra-logs', logs);
  await mlTouchActivity(env, todayMSK());

  let elapsedText = null;
  if (prevStatus) {
    const prevMeta = STATUS_EVENTS[prevStatus.statusType];
    elapsedText = `С «${prevMeta?.label ?? prevStatus.text}» прошло ${formatDuration(Math.round((now - prevStatus.createdAt) / 60000))}.`;
  }
  return { entry, elapsedText };
}

function isValidDateKey(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s || '');
}

async function mlSetFocusDay(env, body) {
  if (!isValidDateKey(body.dateKey)) return jsonResponse({ error: 'dateKey required' }, 400);
  const rawTasks = Array.isArray(body.tasks) ? body.tasks.slice(0, 3) : [];
  const tasks = rawTasks
    .map(t => ({
      id: crypto.randomUUID(),
      name: (t.name || '').trim(),
      estimatedMinutes: Number.isFinite(t.estimatedMinutes) && t.estimatedMinutes > 0 ? Math.round(t.estimatedMinutes) : null,
      status: 'pending',
      startedAt: null,
      completedAt: null,
      actualMinutes: null,
      pausedAt: null,
      pausedMs: 0,
      pausedMinutes: null,
    }))
    .filter(t => t.name);
  if (!tasks.length) return jsonResponse({ error: 'at least one task required' }, 400);

  const focus = await kget(env, 'mylife:focus', {});
  focus[body.dateKey] = { tasks };
  await kset(env, 'mylife:focus', focus);
  return jsonResponse({ focus });
}

async function mlUpdateFocusTask(env, dateKey, body) {
  if (!isValidDateKey(dateKey)) return jsonResponse({ error: 'invalid dateKey' }, 400);
  const focus = await kget(env, 'mylife:focus', {});
  const day = focus[dateKey];
  const task = day && day.tasks.find(t => t.id === body.taskId);
  if (!task) return jsonResponse({ error: 'not found' }, 404);

  const patch = body.patch || {};
  const fields = ['status', 'startedAt', 'completedAt', 'actualMinutes', 'pausedAt', 'pausedMs', 'pausedMinutes'];
  for (const f of fields) {
    if (patch[f] !== undefined) task[f] = patch[f];
  }

  await kset(env, 'mylife:focus', focus);
  return jsonResponse({ focus });
}

async function mlCreateProject(env, body) {
  const projects = await kget(env, 'mylife:projects', mlDefaultProjects());
  const name = (body.name || '').trim();
  if (!name) return jsonResponse({ error: 'name required' }, 400);
  const existing = projects.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (existing) return jsonResponse({ project: existing, projects });
  const project = { id: crypto.randomUUID(), name, order: projects.length, createdAt: Date.now() };
  projects.push(project);
  await kset(env, 'mylife:projects', projects);
  return jsonResponse({ project, projects });
}

async function mlDeleteProject(env, id) {
  if (id === MYLIFE_GENERAL_PROJECT) return jsonResponse({ error: 'cannot delete default project' }, 400);

  const { projects, tasks } = await mlLoadAll(env);
  const nextProjects = projects.filter(p => p.id !== id);
  await kset(env, 'mylife:projects', nextProjects);

  let reassigned = false;
  for (const t of tasks) {
    if (t.projectId === id) { t.projectId = MYLIFE_GENERAL_PROJECT; reassigned = true; }
  }
  if (reassigned) {
    const activeInGeneral = tasks
      .filter(t => t.projectId === MYLIFE_GENERAL_PROJECT && t.status === 'active')
      .sort((a, b) => a.order - b.order);
    activeInGeneral.forEach((t, i) => { t.order = i; });
    await kset(env, 'mylife:tasks', tasks);
  }

  return jsonResponse({ projects: nextProjects });
}

function mlDefaultHabits() {
  return [];
}

function sanitizeDaysOfWeek(days) {
  if (!Array.isArray(days)) return null;
  const clean = [...new Set(days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return clean.length ? clean : null;
}

async function mlCreateHabit(env, body) {
  const habits = await kget(env, 'mylife:habits', mlDefaultHabits());
  const habit = {
    id: crypto.randomUUID(),
    name: (body.name || '').trim() || 'Привычка',
    periodDays: [1, 7, 30].includes(body.periodDays) ? body.periodDays : 1,
    daysOfWeek: sanitizeDaysOfWeek(body.daysOfWeek),
    order: habits.length,
    createdAt: Date.now(),
    log: [],
  };
  habits.push(habit);
  await kset(env, 'mylife:habits', habits);
  return jsonResponse({ habit, habits });
}

async function mlUpdateHabit(env, id, patch) {
  const habits = await kget(env, 'mylife:habits', mlDefaultHabits());
  const habit = habits.find(h => h.id === id);
  if (!habit) return jsonResponse({ error: 'not found' }, 404);

  if (patch.name !== undefined) habit.name = patch.name;
  if (patch.periodDays !== undefined && [1, 7, 30].includes(patch.periodDays)) habit.periodDays = patch.periodDays;
  if (patch.daysOfWeek !== undefined) habit.daysOfWeek = sanitizeDaysOfWeek(patch.daysOfWeek);
  if (patch.order !== undefined) habit.order = patch.order;

  if (patch.toggleDate) {
    const idx = habit.log.indexOf(patch.toggleDate);
    if (idx === -1) habit.log.push(patch.toggleDate);
    else habit.log.splice(idx, 1);
  }

  await kset(env, 'mylife:habits', habits);
  return jsonResponse({ habit });
}

async function mlDeleteHabit(env, id) {
  const habits = await kget(env, 'mylife:habits', mlDefaultHabits());
  const next = habits.filter(h => h.id !== id);
  await kset(env, 'mylife:habits', next);
  return jsonResponse({ habits: next });
}

async function mlCreateTask(env, body) {
  const { tasks, projects } = await mlLoadAll(env);

  let projectId = body.projectId || MYLIFE_GENERAL_PROJECT;
  if (body.newProjectName && body.newProjectName.trim()) {
    const name = body.newProjectName.trim();
    const existing = projects.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      projectId = existing.id;
    } else {
      const newProject = { id: crypto.randomUUID(), name, order: projects.length, createdAt: Date.now() };
      projects.push(newProject);
      projectId = newProject.id;
      await kset(env, 'mylife:projects', projects);
    }
  } else if (!projects.find(p => p.id === projectId)) {
    projectId = MYLIFE_GENERAL_PROJECT;
  }

  const siblingCount = tasks.filter(t => t.projectId === projectId && t.status === 'active').length;

  const task = {
    id: crypto.randomUUID(),
    title: (body.title || '').trim() || 'Без названия',
    description: body.description || '',
    projectId,
    priorityId: body.priorityId || null,
    dueDate: body.dueDate || null,
    plannedMinutes: null,
    status: 'active',
    order: siblingCount,
    createdAt: Date.now(),
    completedAt: null,
    archivedAt: null,
  };

  tasks.push(task);
  await kset(env, 'mylife:tasks', tasks);

  return jsonResponse({ task, projects });
}

async function mlUpdateTask(env, id, patch) {
  const tasks = await kget(env, 'mylife:tasks', []);
  const task = tasks.find(t => t.id === id);
  if (!task) return jsonResponse({ error: 'not found' }, 404);

  const fields = ['title', 'description', 'projectId', 'priorityId', 'dueDate', 'order', 'plannedMinutes'];
  for (const f of fields) {
    if (patch[f] !== undefined) task[f] = patch[f];
  }

  if (patch.status && patch.status !== task.status) {
    task.status = patch.status;
    if (patch.status === 'done') task.completedAt = Date.now();
    if (patch.status === 'archived') task.archivedAt = Date.now();
    if (patch.status === 'active') {
      task.completedAt = null;
      task.archivedAt = null;
    }
  }

  await kset(env, 'mylife:tasks', tasks);
  return jsonResponse({ task });
}

async function mlReorderTasks(env, body) {
  const updates = Array.isArray(body.updates) ? body.updates : [];
  const tasks = await kget(env, 'mylife:tasks', []);

  for (const u of updates) {
    const task = tasks.find(t => t.id === u.id);
    if (!task || !u.patch) continue;
    if (u.patch.projectId !== undefined) task.projectId = u.patch.projectId;
    if (u.patch.order !== undefined) task.order = u.patch.order;
  }

  await kset(env, 'mylife:tasks', tasks);
  return jsonResponse({ tasks });
}

async function mlDeleteTask(env, id) {
  const tasks = await kget(env, 'mylife:tasks', []);
  const next = tasks.filter(t => t.id !== id);
  await kset(env, 'mylife:tasks', next);
  return jsonResponse({ ok: true });
}

// Marks an existing task done (by id) or creates a new one already done — used
// by the Telegram bot when the user reports work they just finished. Returns
// the task itself; its completedAt is what the Progress panel timelines on,
// so no separate log entry is needed.
async function mlLogTaskDone(env, { taskId, title, projectId, newProjectName }) {
  let tasks;
  let task;
  if (taskId) {
    tasks = await kget(env, 'mylife:tasks', []);
    task = tasks.find(t => t.id === taskId);
    if (!task) return null;
  } else {
    const createRes = await mlCreateTask(env, { title, projectId, newProjectName });
    const { task: created } = await createRes.json();
    tasks = await kget(env, 'mylife:tasks', []);
    task = tasks.find(t => t.id === created.id);
  }
  task.status = 'done';
  task.completedAt = Date.now();
  await kset(env, 'mylife:tasks', tasks);
  await mlTouchActivity(env, todayMSK());
  return task;
}

// ── Bulk task operations — one KV round trip for many tasks at once, so a
// request like "delete all my tasks" doesn't require finding and deleting
// each task individually. ──────────────────────────────────────────────────

async function mlBulkCreateTasks(env, body) {
  const items = Array.isArray(body.tasks) ? body.tasks : [];
  if (!items.length) return jsonResponse({ error: 'tasks required' }, 400);

  const { tasks, projects } = await mlLoadAll(env);
  const created = [];

  for (const item of items) {
    let projectId = item.projectId || MYLIFE_GENERAL_PROJECT;
    if (item.newProjectName && item.newProjectName.trim()) {
      const name = item.newProjectName.trim();
      const existing = projects.find(p => p.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        projectId = existing.id;
      } else {
        const newProject = { id: crypto.randomUUID(), name, order: projects.length, createdAt: Date.now() };
        projects.push(newProject);
        projectId = newProject.id;
      }
    } else if (!projects.find(p => p.id === projectId)) {
      projectId = MYLIFE_GENERAL_PROJECT;
    }

    const siblingCount = tasks.filter(t => t.projectId === projectId && t.status === 'active').length
      + created.filter(t => t.projectId === projectId).length;

    const task = {
      id: crypto.randomUUID(),
      title: (item.title || '').trim() || 'Без названия',
      description: item.description || '',
      projectId,
      priorityId: item.priorityId || null,
      dueDate: item.dueDate || null,
      plannedMinutes: null,
      status: 'active',
      order: siblingCount,
      createdAt: Date.now(),
      completedAt: null,
      archivedAt: null,
    };
    tasks.push(task);
    created.push(task);
  }

  await kset(env, 'mylife:tasks', tasks);
  await kset(env, 'mylife:projects', projects);
  return jsonResponse({ created, count: created.length, projects });
}

function mlTaskMatchesFilter(t, filter) {
  if (filter.ids?.length) return filter.ids.includes(t.id);
  if (filter.status && t.status !== filter.status) return false;
  if (filter.projectId && t.projectId !== filter.projectId) return false;
  if (filter.priorityId && t.priorityId !== filter.priorityId) return false;
  return true;
}

function mlFilterIsEmpty(filter) {
  return !filter.ids?.length && !filter.status && !filter.projectId && !filter.priorityId;
}

async function mlBulkUpdateTasks(env, body) {
  const filter = body.filter || {};
  const patch = body.patch || {};
  if (mlFilterIsEmpty(filter)) {
    return jsonResponse({ error: 'filter required: at least one of ids, status, projectId, priorityId' }, 400);
  }

  const tasks = await kget(env, 'mylife:tasks', []);
  const fields = ['title', 'description', 'projectId', 'priorityId', 'dueDate', 'plannedMinutes'];
  let count = 0;

  for (const t of tasks) {
    if (!mlTaskMatchesFilter(t, filter)) continue;
    count++;
    for (const f of fields) {
      if (patch[f] !== undefined) t[f] = patch[f];
    }
    if (patch.status && patch.status !== t.status) {
      t.status = patch.status;
      if (patch.status === 'done') t.completedAt = Date.now();
      if (patch.status === 'archived') t.archivedAt = Date.now();
      if (patch.status === 'active') { t.completedAt = null; t.archivedAt = null; }
    }
  }

  await kset(env, 'mylife:tasks', tasks);
  return jsonResponse({ updated: count });
}

async function mlBulkDeleteTasks(env, body) {
  const filter = body.filter || {};
  if (mlFilterIsEmpty(filter) && !filter.all) {
    return jsonResponse({ error: 'filter required: ids, status, projectId, priorityId, or filter.all=true to delete every task' }, 400);
  }

  const tasks = await kget(env, 'mylife:tasks', []);
  const remaining = filter.all ? [] : tasks.filter(t => !mlTaskMatchesFilter(t, filter));
  const deleted = tasks.length - remaining.length;
  await kset(env, 'mylife:tasks', remaining);
  return jsonResponse({ deleted });
}

async function mlCreatePriority(env, body) {
  const priorities = await kget(env, 'mylife:priorities', mlDefaultPriorities());
  const priority = {
    id: crypto.randomUUID(),
    name: (body.name || '').trim() || 'Приоритет',
    color: body.color || '#CCCCCC',
    order: priorities.length,
  };
  priorities.push(priority);
  await kset(env, 'mylife:priorities', priorities);
  return jsonResponse({ priority, priorities });
}

async function mlUpdatePriority(env, id, patch) {
  const priorities = await kget(env, 'mylife:priorities', mlDefaultPriorities());
  const p = priorities.find(x => x.id === id);
  if (!p) return jsonResponse({ error: 'not found' }, 404);
  if (patch.name !== undefined) p.name = patch.name;
  if (patch.color !== undefined) p.color = patch.color;
  await kset(env, 'mylife:priorities', priorities);
  return jsonResponse({ priority: p, priorities });
}

async function mlDeletePriority(env, id) {
  const priorities = await kget(env, 'mylife:priorities', mlDefaultPriorities());
  const next = priorities.filter(p => p.id !== id);
  await kset(env, 'mylife:priorities', next);

  const tasks = await kget(env, 'mylife:tasks', []);
  let changed = false;
  for (const t of tasks) {
    if (t.priorityId === id) {
      t.priorityId = null;
      changed = true;
    }
  }
  if (changed) await kset(env, 'mylife:tasks', tasks);

  return jsonResponse({ priorities: next });
}

// ── MyLife productivity extensions: focus blocks, streaks, check-ins, ──────────
// recommendations, knowledge base, communication profile, wins, scratchpad.

async function mlTouchActivity(env, dateKey) {
  const days = await kget(env, 'mylife:activity-days', []);
  if (!days.includes(dateKey)) {
    days.push(dateKey);
    await kset(env, 'mylife:activity-days', days);
  }
}

function mlComputeStreak(days) {
  const set = new Set(days);
  let d = todayMSK();
  if (!set.has(d)) d = prevDay(d); // today not logged yet shouldn't zero out an ongoing streak
  let streak = 0;
  while (set.has(d)) {
    streak++;
    d = prevDay(d);
  }
  return streak;
}

async function mlStartFocusBlock(env, body) {
  const blocks = await kget(env, 'mylife:focus-blocks', []);
  for (const b of blocks) {
    if (b.status === 'active') { b.status = 'abandoned'; b.endedAt = Date.now(); }
  }
  const taskTitle = (body.taskTitle || '').trim();
  if (!taskTitle) return jsonResponse({ error: 'taskTitle required' }, 400);
  const block = {
    id: crypto.randomUUID(),
    taskTitle,
    taskId: body.taskId || null,
    durationMinutes: 90,
    startedAt: Date.now(),
    endedAt: null,
    status: 'active',
  };
  blocks.push(block);
  await kset(env, 'mylife:focus-blocks', blocks);
  return jsonResponse({ block });
}

async function mlEndFocusBlock(env, body) {
  const blocks = await kget(env, 'mylife:focus-blocks', []);
  const block = body.id
    ? blocks.find(b => b.id === body.id)
    : [...blocks].reverse().find(b => b.status === 'active');
  if (!block) return jsonResponse({ error: 'no matching focus block' }, 404);
  block.status = body.status === 'abandoned' ? 'abandoned' : 'done';
  block.endedAt = Date.now();
  await kset(env, 'mylife:focus-blocks', blocks);
  if (block.status === 'done') await mlTouchActivity(env, todayMSK());
  return jsonResponse({ block });
}

const MYLIFE_CHECKIN_QUESTIONS = [
  'Что сегодня получилось лучше всего?',
  'Что сегодня забрало больше всего энергии?',
  'Было ли сегодня ощущение потока? Когда именно?',
  'Что я откладывал(а) сегодня и почему?',
  'Как я оцениваю своё тело и энергию прямо сейчас, простыми словами?',
  'Что я хочу отпустить перед сном?',
  'За что я могу себя сегодня похвалить?',
  'Что бы я хотел(а) завтра сделать иначе?',
  'Какая мысль сейчас крутится в голове?',
  'Что сегодня удивило?',
];

function mlPickCheckinQuestions(n = 3) {
  const pool = [...MYLIFE_CHECKIN_QUESTIONS];
  const picked = [];
  while (picked.length < n && pool.length) {
    picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  return picked;
}

async function mlSaveCheckin(env, body) {
  const answers = Array.isArray(body.answers) ? body.answers.filter(a => a && a.question && a.answer) : [];
  if (!answers.length) return jsonResponse({ error: 'answers required' }, 400);
  const checkins = await kget(env, 'mylife:checkins', []);
  const dateKey = isValidDateKey(body.dateKey) ? body.dateKey : todayMSK();
  const entry = { id: crypto.randomUUID(), dateKey, answers, createdAt: Date.now() };
  checkins.push(entry);
  await kset(env, 'mylife:checkins', checkins);
  await mlTouchActivity(env, dateKey);
  return jsonResponse({ checkin: entry });
}

async function mlAddRecommendation(env, body) {
  const text = (body.text || '').trim();
  if (!text) return jsonResponse({ error: 'text required' }, 400);
  const list = await kget(env, 'mylife:recommendations', []);
  const entry = { id: crypto.randomUUID(), text, tag: body.tag || null, createdAt: Date.now() };
  list.push(entry);
  await kset(env, 'mylife:recommendations', list);
  return jsonResponse({ recommendation: entry, recommendations: list });
}

async function mlGetTextBlob(env, key) {
  return jsonResponse({ text: await kget(env, key, '') });
}

async function mlUpdateTextBlob(env, key, body) {
  let text = await kget(env, key, '');
  const addition = (body.text || '').trim();
  text = body.mode === 'replace' || !text ? addition : `${text}\n\n${addition}`;
  await kset(env, key, text);
  return jsonResponse({ text });
}

async function mlAddWin(env, body) {
  const text = (body.text || '').trim();
  if (!text) return jsonResponse({ error: 'text required' }, 400);
  const wins = await kget(env, 'mylife:wins', []);
  const win = { id: crypto.randomUUID(), text, dateKey: isValidDateKey(body.dateKey) ? body.dateKey : todayMSK(), createdAt: Date.now() };
  wins.push(win);
  await kset(env, 'mylife:wins', wins);
  return jsonResponse({ win, wins });
}

async function mlWeeklyReview(env) {
  const snapshot = await mlLoadAll(env);
  const cutoff = Date.now() - 7 * 86400000;
  const completedTasks = snapshot.tasks.filter(t => t.status === 'done' && t.completedAt && t.completedAt >= cutoff);
  const overdueTasks = snapshot.tasks.filter(t => t.status === 'active' && t.dueDate && t.dueDate < todayMSK());
  const blocksThisWeek = snapshot.focusBlocks.filter(b => b.startedAt >= cutoff);
  const doneBlocks = blocksThisWeek.filter(b => b.status === 'done');
  const winsThisWeek = snapshot.wins.filter(w => w.createdAt >= cutoff);
  return {
    streak: snapshot.streak,
    completedTasks: completedTasks.map(t => t.title),
    overdueTasks: overdueTasks.map(t => t.title),
    focusBlocks: { started: blocksThisWeek.length, completed: doneBlocks.length, totalMinutes: doneBlocks.length * 90 },
    wins: winsThisWeek.map(w => w.text),
  };
}

async function mlLinkPreview(env, targetUrl) {
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return jsonResponse({ error: 'invalid url' }, 400);
  }

  const cacheKey = `mylife:preview:${targetUrl}`;
  const cached = await kget(env, cacheKey, null);
  if (cached) return jsonResponse(cached);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MyLifeBot/1.0)' },
    });
    clearTimeout(timeout);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    while (html.length < 100000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
    try { await reader.cancel(); } catch {}

    const titleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<title>([^<]+)<\/title>/i);
    const imageMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);

    const preview = {
      url: targetUrl,
      title: titleMatch ? titleMatch[1].trim().slice(0, 200) : targetUrl,
      image: imageMatch ? imageMatch[1] : null,
    };

    await kset(env, cacheKey, preview, { expirationTtl: 604800 });
    return jsonResponse(preview);
  } catch {
    return jsonResponse({ url: targetUrl, title: targetUrl, image: null });
  }
}

// ── Date helpers ──────────────────────────────────────────────────────────────

function todayMSK() {
  const d = new Date(Date.now() + TZ_OFFSET * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function prevDay(dateStr) {
  const d = new Date(dateStr);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// ── AI helpers ────────────────────────────────────────────────────────────────

const CLAUDE_BASE_SYSTEM = `Ты личный ассистент пользователя в Telegram-боте MyLife.
Форматирование — только HTML для Telegram: <b>жирный</b>, <i>курсив</i>, <code>код</code>, <pre>таблица</pre>. Не используй Markdown-звёздочки (**), решётки (#) и другие markdown-символы.
Отвечай кратко и конкретно. Не задавай уточняющих вопросов — просто выполни задачу. Не добавляй «если хочешь», «дай знать», «готов помочь» и подобные фразы.`;

// Llama via Cloudflare AI — free, used as a fallback when Claude is unavailable
async function callLlamaStreaming(env, { system = '', user }, msgId) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: `${CLAUDE_BASE_SYSTEM}\n\n${system}` });
  else messages.push({ role: 'system', content: CLAUDE_BASE_SYSTEM });
  messages.push({ role: 'user', content: user });

  const stream = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages, stream: true });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = '';
  let lastEditAt = 0;
  let buf = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]' || !payload) continue;
      try {
        const ev = JSON.parse(payload);
        if (ev.response) {
          fullText += ev.response;
          const now = Date.now();
          if (msgId && now - lastEditAt > 1200) {
            lastEditAt = now;
            await tgEdit(env, msgId, fullText + ' ▍');
          }
        }
      } catch {}
    }
  }

  if (msgId && fullText) await tgEdit(env, msgId, fullText);
  return fullText.trim();
}

// Non-streaming AI call — for JSON parsing, short utility calls.
// TEMPORARILY routed through the free Cloudflare Workers AI Llama model
// instead of paid Claude, per owner's request — CLAUDE_API/api.anthropic.com
// is unused while this stands; see git history for the previous Claude body
// to switch back.
async function callClaude(env, { system = '', user, json = false } = {}) {
  const fullSystem = system ? `${CLAUDE_BASE_SYSTEM}\n\n${system}` : CLAUDE_BASE_SYSTEM;
  const result = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [
      { role: 'system', content: fullSystem },
      { role: 'user', content: user },
    ],
  });
  const text = (result?.response ?? '').trim();

  if (json) {
    try {
      return JSON.parse(text.replace(/```json\n?|\n?```/g, '').trim());
    } catch {
      return null;
    }
  }
  return text;
}

// Streaming AI call. TEMPORARILY just delegates to Llama (see callClaude above
// for why); kept as its own function so call sites don't need to change either
// way this gets switched.
async function callClaudeStreaming(env, { system = '', user }, msgId) {
  return callLlamaStreaming(env, { system, user }, msgId);
}

// ── YouTube transcription ────────────────────────────────────────────────────
// YouTube blocks unauthenticated caption scraping from datacenter IPs (incl.
// Cloudflare Workers) with a "sign in to confirm you're not a bot" wall, so we
// use the Supadata API (https://supadata.ai) to fetch transcripts instead.
// Title comes from YouTube's own oEmbed endpoint, which isn't gated.

const YT_MAX_TRANSCRIPT_CHARS = 120000;
const SUPADATA_POLL_ATTEMPTS = 20;
const SUPADATA_POLL_DELAY_MS = 3000;

function extractYouTubeId(text) {
  const m = text.match(/(?:youtube\.com\/watch\?v=|youtube\.com\/shorts\/|youtube\.com\/embed\/|youtu\.be\/|m\.youtube\.com\/watch\?v=)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function fetchYouTubeTitle(videoId) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.title || null;
  } catch {
    return null;
  }
}

function supadataContentToText(data) {
  if (typeof data?.content === 'string') return data.content;
  if (Array.isArray(data?.content)) return data.content.map(c => c.text).join(' ');
  return null;
}

async function pollSupadataJob(env, jobId) {
  for (let i = 0; i < SUPADATA_POLL_ATTEMPTS; i++) {
    await new Promise(r => setTimeout(r, SUPADATA_POLL_DELAY_MS));
    const res = await fetch(`https://api.supadata.ai/v1/transcript/${jobId}`, {
      headers: { 'x-api-key': env.SUPADATA_API_KEY },
    });
    if (res.status === 202) continue;
    if (!res.ok) return null;
    return supadataContentToText(await res.json());
  }
  return null;
}

async function fetchSupadataTranscript(env, videoUrl) {
  const res = await fetch(`https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(videoUrl)}&text=true&mode=auto`, {
    headers: { 'x-api-key': env.SUPADATA_API_KEY },
  });

  if (res.status === 202) {
    const { jobId } = await res.json();
    return pollSupadataJob(env, jobId);
  }
  if (!res.ok) {
    console.error('Supadata transcript error:', res.status, await res.text().catch(() => ''));
    return null;
  }
  return supadataContentToText(await res.json());
}

async function fetchYouTubeTranscript(env, videoId) {
  const [title, transcript] = await Promise.all([
    fetchYouTubeTitle(videoId),
    fetchSupadataTranscript(env, `https://www.youtube.com/watch?v=${videoId}`),
  ]);
  return { title: title || 'YouTube видео', transcript };
}

// Verbose variant used by the transcribe_video MCP tool: unlike
// fetchSupadataTranscript (which collapses every failure to `null` for the
// Telegram bot's generic "couldn't get it" message), this surfaces *why* —
// missing/invalid API key, a Supadata error, or a job that timed out — so
// that failures are actually diagnosable from the tool result.
async function pollSupadataJobVerbose(env, jobId) {
  for (let i = 0; i < SUPADATA_POLL_ATTEMPTS; i++) {
    await new Promise(r => setTimeout(r, SUPADATA_POLL_DELAY_MS));
    const res = await fetch(`https://api.supadata.ai/v1/transcript/${jobId}`, {
      headers: { 'x-api-key': env.SUPADATA_API_KEY },
    });
    if (res.status === 202) continue;
    if (!res.ok) {
      return { transcript: null, errorDetail: `Supadata job error ${res.status}: ${(await res.text().catch(() => '')).slice(0, 500)}` };
    }
    return { transcript: supadataContentToText(await res.json()), errorDetail: null };
  }
  return { transcript: null, errorDetail: `Supadata transcription job for this video did not finish within ${(SUPADATA_POLL_ATTEMPTS * SUPADATA_POLL_DELAY_MS) / 1000}s — it may be a long video still processing; try again in a minute.` };
}

async function fetchSupadataTranscriptVerbose(env, videoUrl) {
  if (!env.SUPADATA_API_KEY) {
    return { transcript: null, errorDetail: 'SUPADATA_API_KEY secret is not set on the Worker.' };
  }
  const res = await fetch(`https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(videoUrl)}&text=true&mode=auto`, {
    headers: { 'x-api-key': env.SUPADATA_API_KEY },
  });

  if (res.status === 202) {
    const { jobId } = await res.json();
    return pollSupadataJobVerbose(env, jobId);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error('Supadata transcript error:', res.status, body);
    return { transcript: null, errorDetail: `Supadata error ${res.status}: ${body.slice(0, 500)}` };
  }
  return { transcript: supadataContentToText(await res.json()), errorDetail: null };
}

function truncateForClaude(transcript) {
  return transcript.length > YT_MAX_TRANSCRIPT_CHARS
    ? transcript.slice(0, YT_MAX_TRANSCRIPT_CHARS) + '\n[транскрипция обрезана]'
    : transcript;
}

async function summarizeYouTubeTranscript(env, title, transcript) {
  return callClaude(env, {
    system: 'Ты делаешь саммари транскрипции YouTube-видео для Telegram. Формат — только HTML (<b>, <i>), списки через "•". Никакого markdown.',
    user: `Название видео: "${title}"\n\nТранскрипция:\n${truncateForClaude(transcript)}\n\nСделай структурированное саммари:\n<b>О чём видео</b> — 1-2 предложения\n<b>Ключевые тезисы</b> — 4-8 пунктов списком\n<b>Вывод</b> — главная мысль\n\nТолько саммари, без предисловий.`,
  });
}

async function handleYoutubeLink(env, videoId) {
  const statusId = await sendGetId(env, '🎥 Достаю транскрипцию видео…');

  let data = null;
  try {
    data = await fetchYouTubeTranscript(env, videoId);
  } catch (e) {
    console.error('YouTube transcript fetch error:', e);
  }

  if (!data || !data.transcript) {
    await editMsg(env, statusId, '⚠️ Не удалось получить транскрипцию этого видео — у него нет субтитров, либо видео недоступно.');
    return;
  }

  const { title, transcript } = data;

  await tgEdit(env, statusId, '🧠 Делаю саммари…');
  const summary = await summarizeYouTubeTranscript(env, title, transcript);

  await tgReq(env, 'deleteMessage', { chat_id: env.OWNER_CHAT_ID, message_id: statusId }).catch(() => {});

  await sendDocument(env, `transcript_${videoId}.txt`, transcript, {
    caption: `📄 Транскрипция: ${title}`,
  });

  const summaryMsgId = await sendGetId(
    env,
    `🎬 <b>${escapeHtml(title)}</b>\n\n${summary}\n\n<i>Ответь на это сообщение вопросом по видео — отвечу с опорой на транскрипцию.</i>`,
  );

  if (summaryMsgId) {
    await kset(env, `yt:transcript:${summaryMsgId}`, { title, transcript, videoId }, { expirationTtl: 60 * 60 * 24 * 60 });
  }
}

async function handleYoutubeQuestion(env, ytData, question) {
  const msgId = await sendGetId(env, '…');
  await callClaudeStreaming(env, {
    system: 'Ты отвечаешь на вопросы по конкретному YouTube-видео на основе его транскрипции. Используй только факты из транскрипции. Если ответа там нет — так и скажи. Формат — только HTML (<b>, <i>), без markdown.',
    user: `Видео: "${ytData.title}"\n\nТранскрипция:\n${truncateForClaude(ytData.transcript)}\n\nВопрос: ${question}`,
  }, msgId);
}


// ── Reels approval (videos made by the Claude Code reels session) ─────────────
//
// The reels session (Claude Code Remote, repo ai-zarabotok-sales) renders a reel
// and posts it here; the bot sends it to the owner with an "Одобрено" button.
// The owner either taps the button or replies to the video (text or voice) with
// edits. Both are forwarded to the session's Routine "Call via API" trigger as
// {"event":"approved"|"feedback","reel_id":...,"version":...,"text":...}; the
// session then re-renders, or sends the cover + caption + pinned comment back
// through /reels/send-photo and /reels/send-text.
//
// Approvals/edits are queued in KV and collected by the session (POST /reels/events,
// polled hourly). If a Routine "Call via API" trigger is configured, they are also
// pushed to it right away.
//
// Secrets (wrangler secret put …):
//   REELS_API_TOKEN      — bearer token the reels session uses for /reels/* (required)
//   REELS_TRIGGER_URL    — optional "Call via API" URL of a Claude Code Routine
//   REELS_TRIGGER_TOKEN  — optional bearer token of that trigger

const REELS_TTL = 60 * 60 * 24 * 60;
const REELS_EVENTS_KEY = 'reels:events';

// Approvals/edits wait here until the reels session collects them (POST /reels/events),
// so the flow works even without a Routine "Call via API" trigger configured.
async function reelsQueueEvent(env, event) {
  const list = (await kget(env, REELS_EVENTS_KEY, [])) || [];
  list.push({ ...event, at: Date.now() });
  await kset(env, REELS_EVENTS_KEY, list.slice(-50), { expirationTtl: REELS_TTL });
}

function reelsAuthorized(request, env) {
  const h = request.headers.get('Authorization') || '';
  return !!env.REELS_API_TOKEN && h === `Bearer ${env.REELS_API_TOKEN}`;
}

function reelsKeyboard(id, approved = false) {
  return approved
    ? { inline_keyboard: [[{ text: '✅ Одобрено, готовлю описание', callback_data: 'reel_noop' }]] }
    : { inline_keyboard: [[{ text: '✅ Одобрено', callback_data: `reel_ok:${id}` }]] };
}

async function tgMultipart(env, method, form) {
  form.append('chat_id', String(env.OWNER_CHAT_ID));
  const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, { method: 'POST', body: form });
  return res.json();
}

async function fireReelsRoutine(env, payload) {
  if (!env.REELS_TRIGGER_URL || !env.REELS_TRIGGER_TOKEN) {
    return { ok: false, status: 0, body: 'REELS_TRIGGER_URL or REELS_TRIGGER_TOKEN secret not set' };
  }
  const res = await fetch(env.REELS_TRIGGER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.REELS_TRIGGER_TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'experimental-cc-routine-2026-04-01',
    },
    body: JSON.stringify({ text: JSON.stringify(payload) }),
  });
  const body = await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, body: body.slice(0, 500) };
}

// Voice reply → text, via Workers AI Whisper (already bound as env.AI).
async function reelsTranscribeVoice(env, fileId) {
  const fileRes = await tgReq(env, 'getFile', { file_id: fileId });
  const filePath = fileRes?.result?.file_path;
  if (!filePath) return '';
  const audioRes = await fetch(`https://api.telegram.org/file/bot${env.TG_TOKEN}/${filePath}`);
  const bytes = new Uint8Array(await audioRes.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const result = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: btoa(bin), language: 'ru' });
  return (result?.text || '').trim();
}

async function handleReelsApi(request, env, path) {
  if (!reelsAuthorized(request, env)) return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'POST only' }, 405);

  if (path === 'send-video') {
    const fd = await request.formData();
    const id = String(fd.get('reel_id') || '').trim();
    const version = String(fd.get('version') || '1').trim();
    const title = String(fd.get('title') || id).trim();
    const note = String(fd.get('note') || '').trim();
    const file = fd.get('file');
    if (!id || !file || typeof file === 'string') return jsonResponse({ ok: false, error: 'reel_id and file are required' }, 400);
    const caption = `🎬 <b>${escapeHtml(title)}</b> · версия ${escapeHtml(version)}`
      + (note ? `\n\n${escapeHtml(note).slice(0, 600)}` : '')
      + `\n\nНажмите «Одобрено» или ответьте на это сообщение текстом или голосовым с правками.`;
    const form = new FormData();
    form.append('video', file, `${id}-v${version}.mp4`);
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');
    form.append('supports_streaming', 'true');
    form.append('reply_markup', JSON.stringify(reelsKeyboard(id)));
    const res = await tgMultipart(env, 'sendVideo', form);
    if (!res?.ok) return jsonResponse({ ok: false, telegram: res }, 502);
    const messageId = res.result.message_id;
    await kset(env, `reelmsg:${messageId}`, { id, version, title }, { expirationTtl: REELS_TTL });
    await kset(env, `reel:${id}`, { id, version, title, message_id: messageId, status: 'sent', sent_at: Date.now() }, { expirationTtl: REELS_TTL });
    return jsonResponse({ ok: true, message_id: messageId });
  }

  if (path === 'send-photo') {
    const fd = await request.formData();
    const file = fd.get('file');
    if (!file || typeof file === 'string') return jsonResponse({ ok: false, error: 'file is required' }, 400);
    const form = new FormData();
    form.append('photo', file, String(fd.get('filename') || 'cover.jpg'));
    const caption = String(fd.get('caption') || '');
    if (caption) { form.append('caption', caption); form.append('parse_mode', 'HTML'); }
    const replyTo = String(fd.get('reply_to_message_id') || '');
    if (replyTo) form.append('reply_to_message_id', replyTo);
    const res = await tgMultipart(env, 'sendPhoto', form);
    return res?.ok ? jsonResponse({ ok: true, message_id: res.result.message_id }) : jsonResponse({ ok: false, telegram: res }, 502);
  }

  if (path === 'send-document') {
    const fd = await request.formData();
    const file = fd.get('file');
    if (!file || typeof file === 'string') return jsonResponse({ ok: false, error: 'file is required' }, 400);
    const form = new FormData();
    form.append('document', file, String(fd.get('filename') || 'file.bin'));
    const caption = String(fd.get('caption') || '');
    if (caption) { form.append('caption', caption); form.append('parse_mode', 'HTML'); }
    const res = await tgMultipart(env, 'sendDocument', form);
    return res?.ok ? jsonResponse({ ok: true, message_id: res.result.message_id }) : jsonResponse({ ok: false, telegram: res }, 502);
  }

  if (path === 'send-text') {
    const b = await request.json().catch(() => ({}));
    if (!b.text) return jsonResponse({ ok: false, error: 'text is required' }, 400);
    const extra = { disable_web_page_preview: true };
    if (b.reply_to_message_id) extra.reply_to_message_id = b.reply_to_message_id;
    if (b.parse_mode === 'none') extra.parse_mode = undefined;
    const res = await send(env, String(b.text), extra);
    return res?.ok ? jsonResponse({ ok: true, message_id: res.result.message_id }) : jsonResponse({ ok: false, telegram: res }, 502);
  }

  if (path === 'events') {
    const list = (await kget(env, REELS_EVENTS_KEY, [])) || [];
    await kset(env, REELS_EVENTS_KEY, [], { expirationTtl: REELS_TTL });
    return jsonResponse({ ok: true, events: list });
  }

  if (path === 'status') {
    const b = await request.json().catch(() => ({}));
    return jsonResponse({ ok: true, reel: await kget(env, `reel:${b.reel_id}`, null) });
  }

  return jsonResponse({ ok: false, error: 'unknown /reels/ path' }, 404);
}

// Reply to a reel video (text or voice) = edits for that reel.
async function handleReelsReply(env, msg, reelRef) {
  let feedback = (msg.text || msg.caption || '').trim();
  if (!feedback && msg.voice) {
    try { feedback = await reelsTranscribeVoice(env, msg.voice.file_id); } catch (e) { console.error('reels voice transcription failed:', e); }
  }
  if (!feedback) {
    await send(env, 'Не смог разобрать правки. Ответьте на видео текстом или голосовым.');
    return;
  }
  const reel = await kget(env, `reel:${reelRef.id}`, {}) || {};
  await kset(env, `reel:${reelRef.id}`, { ...reel, status: 'feedback', last_feedback: feedback, feedback_at: Date.now() }, { expirationTtl: REELS_TTL });
  const event = { event: 'feedback', reel_id: reelRef.id, version: reelRef.version, text: feedback };
  await reelsQueueEvent(env, event);
  const fired = (env.REELS_TRIGGER_URL && env.REELS_TRIGGER_TOKEN) ? await fireReelsRoutine(env, event) : { ok: false };
  const when = fired.ok ? 'Переделываю и пришлю новую версию.' : 'Claude заберёт правки в течение часа, переделает и пришлёт новую версию.';
  await send(env, `✍️ Принял правки к «${escapeHtml(reelRef.title || reelRef.id)}»:\n<i>${escapeHtml(feedback).slice(0, 800)}</i>\n\n${when}`, { reply_to_message_id: msg.message_id });
}

async function handleReelsApprove(env, query, id) {
  const reel = await kget(env, `reel:${id}`, {}) || {};
  await kset(env, `reel:${id}`, { ...reel, status: 'approved', approved_at: Date.now() }, { expirationTtl: REELS_TTL });
  if (query.message?.message_id) {
    await tgReq(env, 'editMessageReplyMarkup', { chat_id: env.OWNER_CHAT_ID, message_id: query.message.message_id, reply_markup: reelsKeyboard(id, true) });
  }
  const event = { event: 'approved', reel_id: id, version: reel.version || '1' };
  await reelsQueueEvent(env, event);
  const fired = (env.REELS_TRIGGER_URL && env.REELS_TRIGGER_TOKEN) ? await fireReelsRoutine(env, event) : { ok: false };
  await send(env, fired.ok
    ? '✅ Принято. Готовлю обложку, описание и закреплённый комментарий.'
    : '✅ Принято. В течение часа пришлю обложку, описание и закреплённый комментарий.');
}

// ── Telegram ──────────────────────────────────────────────────────────────────

async function tgReq(env, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

async function send(env, text, extra = {}, chatId = env.OWNER_CHAT_ID) {
  return tgReq(env, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    ...extra,
  });
}

// Returns message_id from sent message
async function sendGetId(env, text, extra = {}) {
  const res = await send(env, text, extra);
  return res?.result?.message_id ?? null;
}

async function sendDocument(env, filename, content, extra = {}, chatId = env.OWNER_CHAT_ID) {
  const form = new FormData();
  form.append('chat_id', chatId);
  if (extra.caption) form.append('caption', extra.caption);
  form.append('document', new Blob([content], { type: 'text/plain; charset=utf-8' }), filename);
  const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendDocument`, {
    method: 'POST',
    body: form,
  });
  return res.json();
}

async function editMsg(env, messageId, text, extra = {}) {
  return tgReq(env, 'editMessageText', {
    chat_id: env.OWNER_CHAT_ID,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    ...extra,
  });
}

// Silent edit used during streaming — ignores errors (e.g. "message not modified")
async function tgEdit(env, messageId, text) {
  try {
    await tgReq(env, 'editMessageText', {
      chat_id: env.OWNER_CHAT_ID,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
    });
  } catch {}
}

async function typing(env) {
  return tgReq(env, 'sendChatAction', { chat_id: env.OWNER_CHAT_ID, action: 'typing' });
}

// ── Main message handler ──────────────────────────────────────────────────────

const STATUS_KEYBOARD = {
  keyboard: [
    ['🟢 Начал работу', '☕ Ушёл отдыхать'],
    ['🌅 Проснулся', '😴 Лёг спать'],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

// Reply to an assistant/PR question (text or voice) is an answer, not a task report.
async function maybeAnswerGrok(env, msg) {
  const id = await grokReplyQuestionId(env, msg);
  if (!id) return false;
  let text = (msg.text || msg.caption || '').trim();
  if (!text && msg.voice?.file_id) {
    try { text = (await reelsTranscribeVoice(env, msg.voice.file_id)).trim(); }
    catch (e) { console.error('grok voice transcription failed:', e); }
  }
  await submitGrokReply(env, id, text, msg);
  return true;
}

async function handleMessage(env, msg, origin) {
  const chatId = String(msg.chat?.id);

  // Owner-only guard
  if (env.OWNER_CHAT_ID && chatId !== String(env.OWNER_CHAT_ID)) {
    await tgReq(env, 'sendMessage', { chat_id: chatId, text: 'Этот бот личный.' });
    return;
  }

  // Dedup
  const dedupKey = `dedup:${msg.message_id}`;
  if (await env.KV.get(dedupKey)) return;
  await env.KV.put(dedupKey, '1', { expirationTtl: 300 });

  // Reply to a reel video (text or voice) = edits for the reels session.
  // A reply to an assistant/PR question is consumed first so it is not treated as a task.
  if (msg.reply_to_message) {
    if (await maybeAnswerGrok(env, msg)) return;
    const reelRef = await kget(env, `reelmsg:${msg.reply_to_message.message_id}`, null);
    if (reelRef) {
      await handleReelsReply(env, msg, reelRef);
      return;
    }
  }

  // Uploaded file = meeting transcript (Zoom, etc.) → decisions-format summary
  if (msg.document) {
    await handleTranscriptDocument(env, msg, origin);
    return;
  }

  const text = msg.text || msg.caption || '';

  // Reply to a YouTube summary = follow-up question about that video's transcript
  if (msg.reply_to_message && !text.startsWith('/')) {
    const ytData = await kget(env, `yt:transcript:${msg.reply_to_message.message_id}`, null);
    if (ytData) {
      await handleYoutubeQuestion(env, ytData, text);
      return;
    }
  }

  // YouTube link = transcribe + summarize
  const ytVideoId = extractYouTubeId(text);
  if (ytVideoId) {
    await handleYoutubeLink(env, ytVideoId);
    return;
  }

  if (text === '/start' || text === '/help') {
    await send(env, `<b>MyLife-бот</b>\n\nПришли ссылку на YouTube-видео — верну файл с транскрипцией и саммари. Ответь на сообщение с саммари вопросом — отвечу по содержанию видео.\n\n<b>Транскрипция встречи:</b> пришли файлом .txt/.vtt/.srt (например транскрипт из Zoom) — сделаю саммари решений в формате «Имя — решения (дата)».\n\n<b>Задачи:</b> напиши, что ты сделал (например «сделал дизайн лендинга») — найду похожую задачу в трекере и предложу отметить выполненной, а если не найду — спрошу, в какой проект добавить.\n\n<b>Статус дня:</b> кнопки ниже (или просто напиши) — «начал работу» / «ушёл отдыхать» / «проснулся» / «лёг спать». Это не задачи, а метки времени — помогают понять, сколько ты работаешь.\n\nЛюбое другое сообщение — это разговор с твоим MyLife-коучем, который видит твои актуальные задачи, проекты и привычки.\n\n<b>Состояние:</b> 3 раза в день спрошу «как ты?» — нажми оценку 0–10, потом ответь, почему так и что сделаешь, чтобы стало лучше.\n\n<b>Ассистент и PR:</b> вопросы от Grok и новые pull request приходят с кнопками. Нажми кнопку или ответь на это сообщение — ответ уйдёт ассистенту.\n\n/today — календарики и фокус месяца\n/mood — отметить состояние сейчас\n/tasks — саммари старого трекера задач\n/help — справка`, {
      reply_markup: STATUS_KEYBOARD,
    });
    return;
  }

  if (text === '/today') {
    await send(env, await lifeMorningBriefText(env));
    return;
  }

  if (text === '/tasks') {
    await send(env, await mlMorningBriefText(env));
    return;
  }

  if (text === '/mood') {
    await send(env, '🫀 <b>Как ты сейчас?</b>\nОцени состояние от 0 до 10:', { reply_markup: lifeScoreKeyboard(lifeSlotFor()) });
    return;
  }

  if (text.startsWith('/')) {
    await send(env, 'Неизвестная команда. /help');
    return;
  }

  // Answers inside the "как ты сейчас?" dialog (why → what to do)
  if (await lifeHandleMoodMessage(env, text)) return;

  // Day status ping (started work / break / woke up / went to sleep) — not a task
  const statusType = detectStatusEvent(text);
  if (statusType) {
    const { elapsedText } = await mlLogStatusEvent(env, statusType);
    const meta = STATUS_EVENTS[statusType];
    await send(env, `${meta.emoji} Записал: ${meta.label}${elapsedText ? `\n<i>${elapsedText}</i>` : ''}`);
    return;
  }

  // Otherwise, check whether this reports a task the user just finished
  const { tasks, projects } = await mlLoadAll(env);
  const active = tasks.filter(t => t.status === 'active');
  let match = null;
  try {
    match = await matchTaskReport(env, text, active);
  } catch (e) {
    console.error('matchTaskReport failed:', e);
  }

  if (match?.isTaskReport) {
    const matchedTask = match.matchedTaskId ? active.find(t => t.id === match.matchedTaskId) : null;
    const fallbackTitle = (match.suggestedTitle || text).slice(0, 80);

    if (matchedTask) {
      await kset(env, 'session', { state: 'awaiting_task_confirm', taskId: matchedTask.id, rawText: text, suggestedTitle: fallbackTitle });
      await send(env, `Похоже, это задача: <b>${escapeHtml(matchedTask.title)}</b>\nОтметить выполненной?`, {
        reply_markup: { inline_keyboard: [[
          { text: '✅ Да, отметить', callback_data: 'taskdone:yes' },
          { text: '✖️ Нет, это другое', callback_data: 'taskdone:no' },
        ]] },
      });
      return;
    }

    await kset(env, 'session', { state: 'awaiting_task_project', rawText: text, suggestedTitle: fallbackTitle });
    await send(env, `Не нашёл подходящую задачу в трекере. К какому проекту отнести «${escapeHtml(fallbackTitle)}»?`, {
      reply_markup: { inline_keyboard: [
        ...projects.map(p => [{ text: p.name, callback_data: `taskproj:${p.id}` }]),
        [{ text: '✖️ Не добавлять', callback_data: 'taskproj:cancel' }],
      ] },
    });
    return;
  }

  await handleChat(env, text);
}

// Classifies a free-text message: does it report a task the user just finished,
// and if so which active task (if any) it most likely matches.
async function matchTaskReport(env, text, activeTasks) {
  const taskList = activeTasks.slice(0, 80).map(t => `${t.id}: ${t.title}`).join('\n');
  const result = await callClaude(env, {
    system: 'Ты классифицируешь сообщения пользователя в личном трекере задач. Отвечай только валидным JSON.',
    user: `Активные задачи (id: название):\n${taskList || '(нет задач)'}\n\nСообщение пользователя: "${text}"\n\nПользователь часто пишет о сделанной работе в сжатом стиле трекера задач — короткой фразой действие+объект, БЕЗ явного прошедшего времени (например "Ответить Софии по МБА" значит то же самое, что "Ответил Софии по МБА"). Такие короткие фразы-отчёты тоже нужно засчитывать как отчёт о выполненной работе.\n\nЭто отчёт о сделанной/законченной работе (в любой форме — с прошедшим временем или без), или это вопрос к тебе, просьба о совете, обсуждение, планирование будущего, или статус дня (начал работу/отдыхаю/проснулся/сплю)? Вопросы и просьбы о помощи — НЕ отчёт о работе, даже если упоминают задачи.\n\nЕсли это отчёт о работе — сопоставь по смыслу (тот же клиент/тема/действие, не только точное совпадение слов) с одной из активных задач. Если подходящей задачи нет — предложи короткое название (3-6 слов) для новой задачи, в том же сжатом стиле, что писал пользователь.\n\nВерни строго JSON без пояснений:\n{"isTaskReport": true|false, "matchedTaskId": "id или null", "suggestedTitle": "название или null"}`,
    json: true,
  });
  return result || { isTaskReport: false, matchedTaskId: null, suggestedTitle: null };
}

// ── Callback handler ──────────────────────────────────────────────────────────

async function handleCallback(env, query) {
  const data = query.data || '';
  if (data.startsWith('hj:')) {
    await handleHirifyCallback(env, query);
    return;
  }
  if (data.startsWith('gq:')) {
    await handleGrokCallback(env, query);
    return;
  }
  await tgReq(env, 'answerCallbackQuery', { callback_query_id: query.id });

  if (data === 'reel_noop') return;
  if (data.startsWith('reel_ok:')) {
    await handleReelsApprove(env, query, data.slice('reel_ok:'.length));
    return;
  }

  if (data.startsWith('mood:') || data.startsWith('moodgo:')) {
    await lifeHandleMoodCallback(env, data);
    return;
  }

  if (data === 'taskdone:yes') {
    const session = await kget(env, 'session', {});
    if (session.state !== 'awaiting_task_confirm') return;
    await kset(env, 'session', { state: 'idle' });
    const task = await mlLogTaskDone(env, { taskId: session.taskId });
    if (task) await send(env, `✅ Отметил выполненной: <b>${escapeHtml(task.title)}</b>`);
    return;
  }

  if (data === 'taskdone:no') {
    const session = await kget(env, 'session', {});
    if (session.state !== 'awaiting_task_confirm') return;
    const { projects } = await mlLoadAll(env);
    await kset(env, 'session', { state: 'awaiting_task_project', rawText: session.rawText, suggestedTitle: session.suggestedTitle });
    await send(env, `Хорошо. К какому проекту отнести «${escapeHtml(session.suggestedTitle)}»?`, {
      reply_markup: { inline_keyboard: [
        ...projects.map(p => [{ text: p.name, callback_data: `taskproj:${p.id}` }]),
        [{ text: '✖️ Не добавлять', callback_data: 'taskproj:cancel' }],
      ] },
    });
    return;
  }

  if (data.startsWith('taskproj:')) {
    const session = await kget(env, 'session', {});
    if (session.state !== 'awaiting_task_project') return;
    await kset(env, 'session', { state: 'idle' });

    const projectId = data.replace('taskproj:', '');
    if (projectId === 'cancel') {
      await send(env, 'Ок, не добавляю.');
      return;
    }

    const task = await mlLogTaskDone(env, { title: session.suggestedTitle, projectId });
    if (task) await send(env, `✅ Добавил и отметил выполненной: <b>${escapeHtml(task.title)}</b>`);
    return;
  }
}

async function handleChat(env, text) {
  const msgId = await sendGetId(env, '…');
  const snapshot = await mlLoadAll(env);

  const history = await kget(env, 'conv:history', []);
  history.push({ role: 'user', content: text });
  const historyText = history.slice(-12)
    .map(m => `${m.role === 'user' ? 'Пользователь' : 'Коуч'}: ${m.content}`)
    .join('\n');

  const reply = await callClaudeStreaming(env, {
    system: `${MYLIFE_COACH_SYSTEM}\n\nТекущий срез данных пользователя:\n${mlSnapshotSummary(snapshot)}`,
    user: `История переписки (для контекста, отвечай на последнее сообщение пользователя):\n${historyText}`,
  }, msgId);

  history.push({ role: 'assistant', content: reply });
  if (history.length > 30) history.splice(0, history.length - 30);
  await kset(env, 'conv:history', history);
  await mlTouchActivity(env, todayMSK());
}

// ── MyLife «Сегодня»: календарики-кубики, состояние 0–10, фокус месяца ────────
// The new MyLife home (public/mylife/index.html). The old task canvas moved to
// /mylife/tasks/ and keeps its own API above. Everything here is single-user,
// stored in four KV keys:
//   mylife:trackers  — habit "calendars": a period + a regularity → N cubes
//   mylife:moods     — check-ins: score 0–10, why, what to do, "I'm on it"
//   mylife:plans     — { 'YYYY-MM': { intention, projects:[{focus, tasks, notes}] } }
//   mylife:manifesto — the user's own standard, shown on top of the page

const LIFE_TRACKER_MODES = ['daily', 'weekdays', 'weekly', 'total'];
const LIFE_MOOD_KEEP_DAYS = 400;

function lifeAddDays(dateKey, n) {
  const d = new Date(dateKey + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function lifeDaysBetween(a, b) { // inclusive count of days a..b, 0 if b < a
  const diff = Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  return diff < 0 ? 0 : diff + 1;
}

// 0 = Monday … 6 = Sunday
function lifeWeekday(dateKey) {
  return (new Date(dateKey + 'T00:00:00Z').getUTCDay() + 6) % 7;
}

// How many cubes the tracker should have filled over [startDate, untilKey].
// Mirrors trackerTarget() in public/mylife/index.html.
function lifeTrackerTarget(t, untilKey = t.endDate) {
  const end = untilKey < t.endDate ? untilKey : t.endDate;
  const days = lifeDaysBetween(t.startDate, end);
  if (!days) return 0;
  if (t.mode === 'daily') return days;
  if (t.mode === 'weekdays') {
    let n = 0;
    for (let i = 0; i < days; i++) if (t.days.includes(lifeWeekday(lifeAddDays(t.startDate, i)))) n++;
    return n;
  }
  if (t.mode === 'weekly') return Math.round((days * t.perWeek) / 7);
  // total: spread evenly over the whole period
  const all = lifeDaysBetween(t.startDate, t.endDate);
  return Math.round((t.target * days) / all);
}

function lifeTrackerDone(t, untilKey = t.endDate) {
  let n = 0;
  for (const [d, c] of Object.entries(t.log || {})) if (d >= t.startDate && d <= t.endDate && d <= untilKey) n += c;
  return n;
}

function lifeSanitizeTracker(body, prev = {}) {
  const t = { ...prev };
  if (body.name !== undefined) t.name = String(body.name).trim().slice(0, 80) || 'Без названия';
  if (body.emoji !== undefined) t.emoji = String(body.emoji).slice(0, 8);
  if (body.color !== undefined && /^#[0-9a-f]{6}$/i.test(body.color)) t.color = body.color;
  if (body.why !== undefined) t.why = String(body.why).slice(0, 300);
  if (body.mode !== undefined && LIFE_TRACKER_MODES.includes(body.mode)) t.mode = body.mode;
  if (body.days !== undefined) {
    const days = Array.isArray(body.days) ? [...new Set(body.days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
    t.days = days;
  }
  if (body.perWeek !== undefined) t.perWeek = Math.min(7, Math.max(1, parseInt(body.perWeek, 10) || 1));
  if (body.target !== undefined) t.target = Math.min(5000, Math.max(1, parseInt(body.target, 10) || 1));
  if (body.startDate !== undefined && isValidDateKey(body.startDate)) t.startDate = body.startDate;
  if (body.endDate !== undefined && isValidDateKey(body.endDate)) t.endDate = body.endDate;
  if (body.archived !== undefined) t.archived = !!body.archived;
  if (body.order !== undefined && Number.isFinite(body.order)) t.order = body.order;
  if (!t.mode) t.mode = 'daily';
  if (!Array.isArray(t.days) || !t.days.length) t.days = [0, 1, 2, 3, 4];
  if (!t.perWeek) t.perWeek = 3;
  if (!t.target) t.target = 30;
  if (!t.startDate) t.startDate = todayMSK();
  if (!t.endDate || t.endDate < t.startDate) t.endDate = lifeAddDays(t.startDate, 29);
  if (lifeDaysBetween(t.startDate, t.endDate) > 731) t.endDate = lifeAddDays(t.startDate, 730);
  if (!t.color) t.color = '#3F8F6B';
  if (!t.emoji) t.emoji = '';
  if (!t.log || typeof t.log !== 'object') t.log = {};
  return t;
}

async function lifeLoad(env) {
  const [trackers, moods, plans, manifesto] = await Promise.all([
    kget(env, 'mylife:trackers', []),
    kget(env, 'mylife:moods', []),
    kget(env, 'mylife:plans', {}),
    kget(env, 'mylife:manifesto', null),
  ]);
  return { trackers, moods, plans, manifesto, today: todayMSK(), now: Date.now() };
}

// MSK hour → check-in slot shown on the page and in notifications
function lifeSlotFor(ts = Date.now()) {
  const h = new Date(ts + TZ_OFFSET * 3600 * 1000).getUTCHours();
  return h < 12 ? 'morning' : h < 18 ? 'day' : 'evening';
}

async function lifeCreateMood(env, body) {
  const score = Number(body.score);
  if (!Number.isInteger(score) || score < 0 || score > 10) return { error: 'score 0..10 required' };
  const moods = await kget(env, 'mylife:moods', []);
  const now = Date.now();
  const entry = {
    id: crypto.randomUUID(),
    dateKey: todayMSK(),
    slot: ['morning', 'day', 'evening'].includes(body.slot) ? body.slot : lifeSlotFor(now),
    score,
    why: String(body.why || '').slice(0, 2000),
    action: String(body.action || '').slice(0, 2000),
    committedAt: null,
    source: body.source === 'telegram' ? 'telegram' : 'web',
    createdAt: now,
  };
  const cutoff = lifeAddDays(todayMSK(), -LIFE_MOOD_KEEP_DAYS);
  const next = moods.filter(m => m.dateKey >= cutoff);
  next.push(entry);
  await kset(env, 'mylife:moods', next);
  await mlTouchActivity(env, entry.dateKey);
  return { mood: entry };
}

async function lifeUpdateMood(env, id, patch) {
  const moods = await kget(env, 'mylife:moods', []);
  const m = moods.find(x => x.id === id);
  if (!m) return { error: 'not found' };
  if (patch.score !== undefined && Number.isInteger(patch.score) && patch.score >= 0 && patch.score <= 10) m.score = patch.score;
  if (patch.why !== undefined) m.why = String(patch.why).slice(0, 2000);
  if (patch.action !== undefined) m.action = String(patch.action).slice(0, 2000);
  if (patch.committed === true) m.committedAt = m.committedAt || Date.now();
  if (patch.committed === false) m.committedAt = null;
  await kset(env, 'mylife:moods', moods);
  return { mood: m };
}

async function handleLifeApi(request, env, resource, id) {
  const method = request.method;

  if (resource === 'life' && method === 'GET') {
    return jsonResponse(await lifeLoad(env));
  }

  if (resource === 'trackers') {
    const trackers = await kget(env, 'mylife:trackers', []);
    if (method === 'POST' && !id) {
      const t = lifeSanitizeTracker(await readJson(request), {
        id: crypto.randomUUID(), createdAt: Date.now(), order: trackers.length, archived: false,
      });
      trackers.push(t);
      await kset(env, 'mylife:trackers', trackers);
      return jsonResponse({ tracker: t, trackers });
    }
    const idx = trackers.findIndex(t => t.id === id);
    if (idx === -1) return jsonResponse({ error: 'not found' }, 404);
    if (method === 'PATCH') {
      const body = await readJson(request);
      const t = lifeSanitizeTracker(body, trackers[idx]);
      // {mark: {date, value}} sets that day's count; {mark: {date, delta}} adds to it
      if (body.mark && isValidDateKey(body.mark.date) && body.mark.date <= todayMSK()) {
        const cur = t.log[body.mark.date] || 0;
        let v = Number.isFinite(body.mark.value) ? body.mark.value : cur + (Number(body.mark.delta) || 0);
        v = Math.max(0, Math.min(t.mode === 'total' ? 99 : 1, Math.round(v)));
        if (v) t.log[body.mark.date] = v; else delete t.log[body.mark.date];
        if (v > cur) await mlTouchActivity(env, body.mark.date);
      }
      trackers[idx] = t;
      await kset(env, 'mylife:trackers', trackers);
      return jsonResponse({ tracker: t });
    }
    if (method === 'DELETE') {
      trackers.splice(idx, 1);
      await kset(env, 'mylife:trackers', trackers);
      return jsonResponse({ trackers });
    }
  }

  if (resource === 'moods') {
    if (method === 'POST' && !id) {
      const r = await lifeCreateMood(env, await readJson(request));
      return jsonResponse(r, r.error ? 400 : 200);
    }
    if (method === 'PATCH' && id) {
      const r = await lifeUpdateMood(env, id, await readJson(request));
      return jsonResponse(r, r.error ? 404 : 200);
    }
    if (method === 'DELETE' && id) {
      const moods = await kget(env, 'mylife:moods', []);
      await kset(env, 'mylife:moods', moods.filter(m => m.id !== id));
      return jsonResponse({ ok: true });
    }
  }

  if (resource === 'plans' && id && /^\d{4}-\d{2}$/.test(id)) {
    const plans = await kget(env, 'mylife:plans', {});
    if (method === 'GET') return jsonResponse({ plan: plans[id] || null });
    if (method === 'PUT') {
      const text = await request.text();
      if (text.length > 200 * 1024) return jsonResponse({ error: 'payload too large' }, 413);
      let plan;
      try { plan = JSON.parse(text); } catch { return jsonResponse({ error: 'invalid json' }, 400); }
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return jsonResponse({ error: 'expected an object' }, 400);
      plans[id] = {
        intention: String(plan.intention || '').slice(0, 1000),
        projects: (Array.isArray(plan.projects) ? plan.projects : []).slice(0, 30).map(p => ({
          id: String(p.id || crypto.randomUUID()),
          name: String(p.name || '').slice(0, 120),
          color: /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#3F8F6B',
          focus: String(p.focus || '').slice(0, 500),
          notes: String(p.notes || '').slice(0, 10000),
          tasks: (Array.isArray(p.tasks) ? p.tasks : []).slice(0, 50).map(t => ({
            id: String(t.id || crypto.randomUUID()),
            text: String(t.text || '').slice(0, 300),
            done: !!t.done,
            doneAt: t.done ? (Number(t.doneAt) || Date.now()) : null,
          })),
        })),
        updatedAt: Date.now(),
      };
      await kset(env, 'mylife:plans', plans);
      return jsonResponse({ plan: plans[id] });
    }
  }

  if (resource === 'manifesto' && method === 'PUT') {
    const body = await readJson(request);
    const text = String(body.text || '').slice(0, 1000);
    await kset(env, 'mylife:manifesto', text);
    return jsonResponse({ manifesto: text });
  }

  return null;
}

// ── Notifications: three check-ins a day (push + Telegram 0–10 buttons) ──────

const LIFE_SLOT_TEXT = {
  morning: { title: 'Доброе утро. Как ты сейчас?', body: 'Оцени состояние 0–10 и посмотри фокус дня.' },
  day: { title: 'Как ты сейчас?', body: 'Середина дня — оцени состояние 0–10.' },
  evening: { title: 'Как ты сейчас?', body: 'Вечер — оцени состояние 0–10 и отметь календарики.' },
};

function lifeScoreKeyboard(slot) {
  const row = n => ({ text: String(n), callback_data: `mood:${slot}:${n}` });
  return { inline_keyboard: [[0, 1, 2, 3, 4, 5].map(row), [6, 7, 8, 9, 10].map(row)] };
}

async function lifeSendCheckinPrompts(env, slot) {
  const t = LIFE_SLOT_TEXT[slot];
  await pushBroadcast(env, { title: t.title, body: t.body, tag: `mylife-checkin-${slot}`, url: `/mylife/?checkin=${slot}` });
  if (env.TG_TOKEN && env.OWNER_CHAT_ID) {
    await send(env, `🫀 <b>${t.title}</b>\nОцени состояние от 0 до 10:`, { reply_markup: lifeScoreKeyboard(slot) });
  }
}

// Telegram side of the check-in: score button → "почему?" → "что сделаешь?" →
// "иду улучшать" button. Session state lives in the shared 'session' KV key.
async function lifeHandleMoodCallback(env, data) {
  if (data.startsWith('mood:')) {
    const [, slot, raw] = data.split(':');
    const r = await lifeCreateMood(env, { score: parseInt(raw, 10), slot, source: 'telegram' });
    if (r.error) return;
    await kset(env, 'session', { state: 'awaiting_mood_why', moodId: r.mood.id, at: Date.now() });
    await send(env, `Записал: <b>${r.mood.score}/10</b>.\n\nПочему ты себя так ощущаешь?`);
    return;
  }
  if (data.startsWith('moodgo:')) {
    const id = data.slice('moodgo:'.length);
    const r = await lifeUpdateMood(env, id, { committed: true });
    if (r.error) return;
    await send(env, '✊ Принято. Иди и делай — ты сам за это отвечаешь.');
  }
}

// Returns true if the message was consumed by the check-in dialog.
async function lifeHandleMoodMessage(env, text) {
  const session = await kget(env, 'session', {});
  if (!String(session.state || '').startsWith('awaiting_mood_')) return false;
  // An unanswered check-in mustn't swallow unrelated messages hours later.
  if (!session.at || Date.now() - session.at > 3 * 3600 * 1000) {
    await kset(env, 'session', { state: 'idle' });
    return false;
  }
  if (session.state === 'awaiting_mood_why') {
    await lifeUpdateMood(env, session.moodId, { why: text });
    await kset(env, 'session', { state: 'awaiting_mood_action', moodId: session.moodId, at: Date.now() });
    await send(env, 'Что ты должен сделать, чтобы улучшить своё состояние?');
    return true;
  }
  if (session.state === 'awaiting_mood_action') {
    await lifeUpdateMood(env, session.moodId, { action: text });
    await kset(env, 'session', { state: 'idle' });
    await send(env, `Твой шаг: <b>${escapeHtml(text)}</b>`, {
      reply_markup: { inline_keyboard: [[{ text: '✊ Иду улучшать состояние', callback_data: `moodgo:${session.moodId}` }]] },
    });
    return true;
  }
  return false;
}

// Morning Telegram brief for the new home: calendars, month focus, yesterday's mood.
async function lifeMorningBriefText(env) {
  const { trackers, moods, plans, manifesto, today } = await lifeLoad(env);
  const yesterday = lifeAddDays(today, -1);
  const lines = ['🌅 <b>MyLife — сегодня</b>'];
  if (manifesto) lines.push(`<i>${escapeHtml(manifesto)}</i>`);

  const live = trackers.filter(t => !t.archived && t.startDate <= today && t.endDate >= today);
  if (live.length) {
    lines.push('', '<b>Календарики:</b>');
    for (const t of live) {
      const total = lifeTrackerTarget(t);
      const done = lifeTrackerDone(t);
      const expected = lifeTrackerTarget(t, yesterday);
      const doneByYesterday = lifeTrackerDone(t, yesterday);
      const gap = expected - doneByYesterday;
      const pace = gap > 0 ? `отстаёшь на ${gap}` : 'в графике';
      lines.push(`• ${escapeHtml(t.name)} — ${done}/${total} · ${pace}`);
    }
  }

  const plan = plans[today.slice(0, 7)];
  if (plan) {
    if (plan.intention) lines.push('', `🎯 <b>Месяц:</b> ${escapeHtml(plan.intention)}`);
    for (const p of plan.projects || []) {
      const open = (p.tasks || []).filter(t => !t.done && t.text);
      if (!p.focus && !open.length) continue;
      lines.push('', `<b>${escapeHtml(p.name || 'Проект')}</b>${p.focus ? ` — ${escapeHtml(p.focus)}` : ''}`);
      for (const t of open.slice(0, 3)) lines.push(`⬜ ${escapeHtml(t.text)}`);
    }
  }

  const yMoods = moods.filter(m => m.dateKey === yesterday);
  if (yMoods.length) {
    const avg = yMoods.reduce((s, m) => s + m.score, 0) / yMoods.length;
    lines.push('', `Вчера состояние в среднем: <b>${avg.toFixed(1)}/10</b>`);
  }
  return lines.join('\n');
}

// ── Scheduled jobs ────────────────────────────────────────────────────────────

async function sendSocialReport(env, now) {
  const moscow = new Date(now + TZ_OFFSET * 3600e3);
  if (moscow.getUTCHours() !== 21) return;
  const day = moscow.toISOString().slice(0, 10);
  const key = 'social:report_date';
  if (await env.KV.get(key) === day) return;

  const reports = await Promise.all([
    instagramDailyReport(env, now),
    youtubeDailyReport(env, now),
    tiktokDailyReport(env, now),
  ]);
  const sections = ['📊 <b>Аналитика соцсетей</b>', ...reports.filter(Boolean)];
  const fits = text => [...sections, text].join('\n\n')
    .replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot);/g, 'x').length <= 4096;
  const threads = await threadsDailyReport(env, now, fits);
  if (threads) sections.push(threads.text);
  if (sections.length === 1) return;

  const result = await send(env, sections.join('\n\n'), { disable_web_page_preview: true });
  if (!result?.ok) throw new Error(`Telegram rejected the social report (${result?.error_code ?? 'unknown'})`);
  await env.KV.put(key, day);
  await threads?.save();
}

async function handleScheduled(env, cron, scheduledTime = Date.now()) {
  // Every minute: Threads posts go out at their exact minute (threads/threads.js).
  // Everything else below keeps its old every-5-minutes pace. One cron instead of two,
  // because the free plan allows only 5 cron triggers per worker.
  if (cron === '* * * * *' || cron === '*/5 * * * *') {
    await crmReconcileArchive(env).catch(() => console.warn('CRM archive retry pending'));
    if (cron === '* * * * *' && new Date(scheduledTime).getUTCMinutes() % 5 !== 0) {
      await threadsPublishTick(env, send);
      return;
    }
    // Every 5 minutes — Zoom transcript polling fallback (see checkPendingZoomTranscripts).
    // Kept outside the MAILINGS_PAUSED gate below: pausing the daily task-summary/push
    // mailings shouldn't also stop recordings from reaching Telegram.
    // Independent jobs — one failing mustn't skip the other.
    const results = await Promise.allSettled([checkPendingZoomTranscripts(env), crmProcessQueue(env), threadsTick(env, send), instagramTick(env, send), youtubeTick(env, send), tiktokTick(env, send), deliverHirifyCards(env)]);
    try { await sendSocialReport(env, scheduledTime); }
    catch (e) { console.error('Social report failed:', e); }
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    return;
  }

  if (env.MAILINGS_PAUSED === 'true') return;

  // 9:00 MSK = 6:00 UTC — entrepreneur content summary
  if (cron === '0 6 * * *') {
    await sendEntrepreneurSummary(env);
    return;
  }

  // Three check-ins a day — "как ты сейчас?" 0–10 (push + Telegram buttons).
  // 7:00 MSK = 4:00 UTC — plus the morning brief (calendars + month focus).
  if (cron === '0 4 * * *') {
    await send(env, await lifeMorningBriefText(env));
    await lifeSendCheckinPrompts(env, 'morning');
    return;
  }

  // 13:00 MSK = 10:00 UTC
  if (cron === '0 10 * * *') {
    await lifeSendCheckinPrompts(env, 'day');
    return;
  }

  // 21:00 MSK = 18:00 UTC
  if (cron === '0 18 * * *') {
    await lifeSendCheckinPrompts(env, 'evening');
    return;
  }
}

// ── Entrepreneur Content Summary (RSS/YouTube aggregation + AI summarization) ──

const ENTREPRENEUR_SOURCES = [
  { type: 'rss', name: 'Paul Graham Essays', url: 'http://www.aaronsw.com/2002/feeds/pgessays.xml' },
  { type: 'rss', name: 'Y Combinator News', url: 'https://news.ycombinator.com/rss' },
  { type: 'rss', name: 'Indie Hackers', url: 'https://www.indiehackers.com/feed.xml' },
  { type: 'rss', name: 'Sam Altman Blog', url: 'https://blog.samaltman.com/feed' },
  { type: 'youtube', name: 'Startup content', channels: ['UC8uY2Ti-cEOr_1N9F1DJIA'] }, // Technics
];

async function fetchRSSFeed(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    const text = await res.text();

    const items = [];
    const itemMatches = text.match(/<item>[\s\S]*?<\/item>/g) || [];

    for (const itemText of itemMatches.slice(0, 5)) {
      const titleMatch = itemText.match(/<title>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))<\/title>/);
      const linkMatch = itemText.match(/<link>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))<\/link>/);
      const descMatch = itemText.match(/<description>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))<\/description>/);

      const title = titleMatch ? (titleMatch[1] || titleMatch[2]) : '';
      const link = linkMatch ? (linkMatch[1] || linkMatch[2]) : '';
      const desc = descMatch ? (descMatch[1] || descMatch[2]) : '';

      if (title && link) {
        items.push({ title: title.trim(), url: link.trim(), description: desc.trim().slice(0, 500) });
      }
    }
    return items;
  } catch {
    return [];
  }
}

async function summarizeContent(env, content) {
  const prompt = `Дай краткий саммари (2-3 предложения) о ключевых идеях из следующего контента для предпринимателя:

"${content}"

Фокусируйся на практичных идеях и уроках, которые можно применить в бизнесе.`;

  return callClaude(env, { user: prompt });
}

async function fetchEntrepreneurContent(env) {
  const allContent = [];

  for (const source of ENTREPRENEUR_SOURCES) {
    if (source.type === 'rss') {
      try {
        const items = await fetchRSSFeed(source.url);
        for (const item of items) {
          allContent.push({
            source: source.name,
            title: item.title,
            url: item.url,
            snippet: item.description,
            id: `${source.name}:${item.url}`,
          });
        }
      } catch (e) {
        console.error(`Error fetching RSS from ${source.name}:`, e);
      }
    }
  }

  return allContent;
}

async function sendEntrepreneurSummary(env) {
  try {
    // Get recently fetched content that hasn't been summarized yet
    const allContent = await fetchEntrepreneurContent(env);
    const processedIds = await kget(env, 'entrepreneur:processed-ids', {});

    const newContent = allContent.filter(c => !processedIds[c.id]);

    if (newContent.length === 0) {
      return;
    }

    // Summarize each new piece of content
    const summaries = [];
    for (const content of newContent.slice(0, 5)) {
      try {
        const summary = await summarizeContent(env, `${content.title}\n\n${content.snippet}`);
        summaries.push({
          source: content.source,
          title: content.title,
          url: content.url,
          summary,
        });
        processedIds[content.id] = Date.now();
      } catch (e) {
        console.error(`Error summarizing content from ${content.source}:`, e);
      }
    }

    // Save processed IDs
    await kset(env, 'entrepreneur:processed-ids', processedIds, { expirationTtl: 7 * 24 * 60 * 60 }); // Keep for 7 days

    // Send summaries via Telegram if we have any
    if (summaries.length > 0) {
      const lines = ['📚 <b>Новые идеи от предпринимателей</b>', ''];

      for (const item of summaries) {
        lines.push(`<b>${escapeHtml(item.title)}</b>`);
        lines.push(`<i>${escapeHtml(item.source)}</i>`);
        lines.push(escapeHtml(item.summary));
        lines.push(`<a href="${escapeHtml(item.url)}">Читать полностью</a>`);
        lines.push('');
      }

      const message = lines.join('\n').slice(0, 4096);
      await send(env, message);
    }
  } catch (e) {
    console.error('Error in sendEntrepreneurSummary:', e);
  }
}

async function mlMorningBriefText(env) {
  const snapshot = await mlLoadAll(env);
  const today = todayMSK();
  const focus = snapshot.focus[today];
  const active = snapshot.tasks.filter(t => t.status === 'active');
  const dueToday = active.filter(t => t.dueDate === today);
  const overdue = active.filter(t => t.dueDate && t.dueDate < today);

  const projectName = id => snapshot.projects.find(p => p.id === id)?.name || id;

  const lines = [`🌅 <b>Саммари задач</b>`, `🔥 Стрик: ${snapshot.streak} дн.`];

  if (focus?.tasks?.length) {
    lines.push('', '<b>Фокус на сегодня:</b>');
    for (const t of focus.tasks) {
      const mark = t.status === 'done' ? '✅' : t.status === 'skipped' ? '⊘' : '⬜';
      lines.push(`${mark} ${t.name}${t.estimatedMinutes ? ` (~${t.estimatedMinutes} мин)` : ''}`);
    }
  }

  if (overdue.length) {
    lines.push('', `<b>Просрочено (${overdue.length}):</b>`);
    for (const t of overdue.slice(0, 10)) lines.push(`• ${t.title} — ${projectName(t.projectId)}`);
  }

  if (dueToday.length) {
    lines.push('', `<b>Срок сегодня (${dueToday.length}):</b>`);
    for (const t of dueToday.slice(0, 10)) lines.push(`• ${t.title} — ${projectName(t.projectId)}`);
  }

  lines.push('', `Всего активных задач: ${active.length}`);

  return lines.join('\n');
}

// ── Web Push (RFC 8291/8292) ─────────────────────────────────────────────────
// Sends browser push notifications (Chrome, Safari 16.4+ as an installed PWA)
// using VAPID auth + aes128gcm payload encryption, no external dependency.

function b64urlToBytes(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

function bytesToB64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(...arrs) {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

function vapidJwk(env) {
  return JSON.parse(env.VAPID_PRIVATE_JWK);
}

function vapidPublicKeyRaw(env) {
  const jwk = vapidJwk(env);
  return bytesToB64url(concatBytes(new Uint8Array([0x04]), b64urlToBytes(jwk.x), b64urlToBytes(jwk.y)));
}

async function buildVapidJWT(env, audience) {
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'mailto:owner@example.com',
  };
  const encHeader = bytesToB64url(new TextEncoder().encode(JSON.stringify(header)));
  const encPayload = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${encHeader}.${encPayload}`;
  const key = await crypto.subtle.importKey('jwk', vapidJwk(env), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${bytesToB64url(new Uint8Array(sig))}`;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, dataBytes));
}

async function hkdfExpand(prk, info, length) {
  const t1 = await hmacSha256(prk, concatBytes(info, new Uint8Array([1])));
  return t1.slice(0, length);
}

// RFC 8291 §3.4 — derive the aes128gcm content-encryption key/nonce from the
// subscriber's P-256 key + auth secret and an ephemeral application-server keypair.
async function encryptWebPushPayload(subscription, payloadObj) {
  const p256dh = b64urlToBytes(subscription.keys.p256dh);
  const authSecret = b64urlToBytes(subscription.keys.auth);

  const uaPublicKey = await crypto.subtle.importKey('raw', p256dh, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const asKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256);
  const ecdhSecret = new Uint8Array(sharedBits);

  const prk = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(new TextEncoder().encode('WebPush: info\0'), p256dh, asPublicRaw);
  const ikm = await hkdfExpand(prk, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk2 = await hmacSha256(salt, ikm);
  const cek = await hkdfExpand(prk2, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(prk2, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const recordPlain = concatBytes(plaintext, new Uint8Array([2])); // aes128gcm last-record delimiter

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, recordPlain));

  const rs = ciphertext.length;
  const header = concatBytes(
    salt,
    new Uint8Array([(rs >>> 24) & 0xff, (rs >>> 16) & 0xff, (rs >>> 8) & 0xff, rs & 0xff]),
    new Uint8Array([asPublicRaw.length]),
    asPublicRaw,
  );

  return concatBytes(header, ciphertext);
}

async function sendWebPush(env, subscription, payloadObj) {
  const audience = new URL(subscription.endpoint).origin;
  const jwt = await buildVapidJWT(env, audience);
  const body = await encryptWebPushPayload(subscription, payloadObj);
  return fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'TTL': '86400',
      'Authorization': `vapid t=${jwt}, k=${vapidPublicKeyRaw(env)}`,
    },
    body,
  });
}

async function pushBroadcast(env, payloadObj) {
  if (!env.VAPID_PRIVATE_JWK) return;
  const subs = await kget(env, 'mylife:push-subs', []);
  if (!subs.length) return;
  const alive = [];
  for (const sub of subs) {
    try {
      const res = await sendWebPush(env, sub, payloadObj);
      if (res.status === 404 || res.status === 410) continue; // subscription expired/gone
      alive.push(sub);
    } catch (e) {
      console.error('Web push send failed:', e);
      alive.push(sub); // transient error — keep and retry next time
    }
  }
  if (alive.length !== subs.length) await kset(env, 'mylife:push-subs', alive);
}

async function mlPushSubscribe(env, body) {
  const sub = body.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return jsonResponse({ error: 'invalid subscription' }, 400);
  const subs = await kget(env, 'mylife:push-subs', []);
  const next = subs.filter(s => s.endpoint !== sub.endpoint);
  next.push(sub);
  await kset(env, 'mylife:push-subs', next);
  return jsonResponse({ ok: true });
}

async function mlPushUnsubscribe(env, body) {
  const subs = await kget(env, 'mylife:push-subs', []);
  const next = subs.filter(s => s.endpoint !== body.endpoint);
  await kset(env, 'mylife:push-subs', next);
  return jsonResponse({ ok: true });
}

// ── MCP server (Claude custom connector) ─────────────────────────────────────
// Exposes MyLife (tasks/projects/priorities/habits/focus + a business-coach
// chat) as a remote MCP server so Claude can read and edit everything and
// give coaching advice grounded in the real data.
// Auth: shared secret via `MYLIFE_MCP_TOKEN` (wrangler secret), passed as
// either `Authorization: Bearer <token>` or `?token=<token>` on the URL that
// goes into Claude's "Remote MCP server URL" field, e.g.
//   https://<worker-domain>/mylife/mcp?token=<token>

const MCP_PROTOCOL_VERSION = '2025-06-18';

const MYLIFE_COACH_SYSTEM = `Ты — прямой и практичный бизнес-коуч и продуктивный ассистент пользователя в приложении MyLife (личный трекер задач, проектов, привычек и фокус-дня).
Отвечай на языке пользователя (по умолчанию — русский), простым текстом или Markdown, без HTML-тегов.
Опирайся на переданный ниже срез данных (задачи, проекты, приоритеты, привычки, база знаний, профиль общения, стрик, недавние победы и рекомендации), если он есть — давай конкретные, выполнимые советы, помогай расставлять приоритеты, замечай риски (просроченные задачи, заброшенные привычки) и задавай не более одного уточняющего вопроса, только если это критично.
Если пользователь просит что-то запомнить о себе (стиль общения, что раздражает/помогает) — используй mylife_update_comm_profile с mode "append". Если хочешь зафиксировать важный вывод или рекомендацию, чтобы она не потерялась — используй mylife_add_recommendation.
Не лей воду, не извиняйся, не проси прощения за прошлые ответы.`;

const MYLIFE_STUCK_SYSTEM = `Пользователь застрял на задаче и не может сдвинуться с места. Не утешай и не читай мотивационные речи. Твоя единственная цель — предложить САМУЮ маленькую версию задачи, с которой можно начать прямо сейчас (буквально 2-10 минут действия). Дай один конкретный первый шаг и, если уместно, ещё один запасной вариант. Коротко, без воды.`;

// TEMPORARILY routed through Llama, same as callClaude/callClaudeStreaming above.
async function callClaudeCoach(env, { system, user }) {
  const result = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });
  return (result?.response ?? '').trim();
}

function mlSnapshotSummary(snapshot) {
  const { tasks, projects, priorities, habits, knowledge, commProfile, streak, wins, recommendations } = snapshot;
  const projectName = id => projects.find(p => p.id === id)?.name || id;
  const priorityName = id => priorities.find(p => p.id === id)?.name || '—';
  const active = tasks.filter(t => t.status === 'active').sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'));
  const lines = [];
  lines.push(`Стрик: ${streak} дн. подряд`);
  lines.push(`Проекты: ${projects.map(p => p.name).join(', ') || '—'}`);
  lines.push(`Активные задачи (${active.length}):`);
  for (const t of active.slice(0, 60)) {
    lines.push(`- [${t.id}] "${t.title}" | проект: ${projectName(t.projectId)} | приоритет: ${priorityName(t.priorityId)} | срок: ${t.dueDate || '—'}`);
  }
  if (habits.length) {
    lines.push(`Привычки: ${habits.map(h => h.name).join(', ')}`);
  }
  if (knowledge) lines.push(`\nБаза знаний о проектах/жизни пользователя:\n${knowledge}`);
  if (commProfile) lines.push(`\nКак лучше общаться с пользователем:\n${commProfile}`);
  if (wins?.length) lines.push(`\nНедавние маленькие победы: ${wins.slice(-5).map(w => w.text).join('; ')}`);
  if (recommendations?.length) lines.push(`\nПоследние сохранённые рекомендации: ${recommendations.slice(-5).map(r => r.text).join('; ')}`);
  return lines.join('\n');
}

function mcpJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

function mcpResult(id, result) {
  return mcpJson({ jsonrpc: '2.0', id, result });
}

function mcpError(id, code, message, status = 200) {
  return mcpJson({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);
}

function mcpToolText(obj, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], isError };
}

async function mcpResponseToToolResult(resPromise) {
  const res = await resPromise;
  let body;
  try { body = await res.json(); } catch { body = {}; }
  return mcpToolText(body, res.status >= 400);
}

const MCP_TOOLS = [
  {
    name: 'mylife_life_overview',
    description: 'Get the MyLife home screen data: habit calendars (trackers with period, regularity, per-day log), mood check-ins (score 0-10, why, what to do, whether the user committed), monthly plans (intention, projects with focus, key tasks, notes) and the user\'s personal standard (manifesto). Use this to coach on consistency, state and monthly focus.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mylife_get_snapshot',
    description: 'Get everything in MyLife: tasks, projects, priorities, habits, extra notes/logs and the focus-day plan. Use this first to see current state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mylife_list_tasks',
    description: 'List tasks, optionally filtered by status and/or project.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'done', 'archived'], description: 'Filter by status. Omit for all statuses.' },
        projectId: { type: 'string', description: 'Filter by project id. Omit for all projects.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_create_task',
    description: 'Create a new task. If newProjectName is given and does not match an existing project, a new project is created for it.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        projectId: { type: 'string', description: 'Existing project id. Defaults to the "general" project.' },
        newProjectName: { type: 'string', description: 'Create (or reuse) a project with this name for the task.' },
        priorityId: { type: 'string' },
        dueDate: { type: 'string', description: 'YYYY-MM-DD' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_update_task',
    description: 'Update fields on an existing task, including moving it between projects, changing status (active/done/archived), priority, due date, or planned minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        projectId: { type: 'string' },
        priorityId: { type: 'string' },
        dueDate: { type: 'string', description: 'YYYY-MM-DD' },
        status: { type: 'string', enum: ['active', 'done', 'archived'] },
        plannedMinutes: { type: 'number' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_delete_task',
    description: 'Permanently delete a single task. For deleting several/all tasks at once, use mylife_bulk_delete_tasks instead — it is much cheaper than calling this per task.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'mylife_bulk_create_tasks',
    description: 'Create multiple tasks in a single call. Use whenever the user asks to add several tasks at once instead of calling mylife_create_task repeatedly.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              projectId: { type: 'string' },
              newProjectName: { type: 'string' },
              priorityId: { type: 'string' },
              dueDate: { type: 'string', description: 'YYYY-MM-DD' },
            },
            required: ['title'],
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_bulk_update_tasks',
    description: 'Update every task matching a filter (or an explicit list of ids) in one call — e.g. mark everything in a project done, or move everything with a given priority to another project. Much cheaper than calling mylife_update_task per task.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'object',
          description: 'At least one of ids/status/projectId/priorityId is required. If ids is given, the other fields are ignored.',
          properties: {
            ids: { type: 'array', items: { type: 'string' } },
            status: { type: 'string', enum: ['active', 'done', 'archived'] },
            projectId: { type: 'string' },
            priorityId: { type: 'string' },
          },
          additionalProperties: false,
        },
        patch: {
          type: 'object',
          description: 'Fields to apply to every matched task.',
          properties: {
            status: { type: 'string', enum: ['active', 'done', 'archived'] },
            projectId: { type: 'string' },
            priorityId: { type: 'string' },
            dueDate: { type: 'string', description: 'YYYY-MM-DD' },
          },
          additionalProperties: false,
        },
      },
      required: ['filter', 'patch'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_bulk_delete_tasks',
    description: 'Delete every task matching a filter (or an explicit list of ids) in a single call — e.g. "delete all my tasks" or "delete all done tasks in project X". Much cheaper than finding and calling mylife_delete_task per task. Pass filter.all=true to delete every task in MyLife.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'object',
          description: 'At least one of ids/status/projectId/priorityId/all is required.',
          properties: {
            ids: { type: 'array', items: { type: 'string' } },
            status: { type: 'string', enum: ['active', 'done', 'archived'] },
            projectId: { type: 'string' },
            priorityId: { type: 'string' },
            all: { type: 'boolean', description: 'Delete every task, ignoring the other filter fields. Use only when the user clearly asked to delete everything.' },
          },
          additionalProperties: false,
        },
      },
      required: ['filter'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_create_project',
    description: 'Create a new project (or return the existing one if the name already matches).',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'mylife_delete_project',
    description: 'Delete a project. Its tasks are reassigned to the default "general" project. The "general" project itself cannot be deleted.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'mylife_create_priority',
    description: 'Create a new priority label (e.g. "Urgent") with an optional hex color.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, color: { type: 'string', description: 'Hex color, e.g. #F29AA3' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_update_priority',
    description: 'Rename or recolor an existing priority.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, color: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_delete_priority',
    description: 'Delete a priority label. Tasks using it are left without a priority.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'mylife_create_habit',
    description: 'Create a recurring habit to track.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        periodDays: { type: 'number', enum: [1, 7, 30], description: 'How often it should repeat: daily(1)/weekly(7)/monthly(30).' },
        daysOfWeek: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'Optional specific weekdays, 0=Sunday.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_update_habit',
    description: 'Update a habit\'s name/schedule, or toggle its completion log for a specific date (pass toggleDate as YYYY-MM-DD to mark/unmark that day done).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        periodDays: { type: 'number', enum: [1, 7, 30] },
        daysOfWeek: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } },
        toggleDate: { type: 'string', description: 'YYYY-MM-DD, toggles that date in the habit log' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_delete_habit',
    description: 'Delete a habit.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'mylife_add_note',
    description: 'Add a free-form note/log entry (extra log) for a given date.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, dateKey: { type: 'string', description: 'YYYY-MM-DD, defaults to today' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_delete_note',
    description: 'Delete a note/log entry by id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'mylife_set_focus_day',
    description: 'Set (replace) the focus plan (up to 3 tasks) for a given day.',
    inputSchema: {
      type: 'object',
      properties: {
        dateKey: { type: 'string', description: 'YYYY-MM-DD' },
        tasks: {
          type: 'array',
          maxItems: 3,
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, estimatedMinutes: { type: 'number' } },
            required: ['name'],
          },
        },
      },
      required: ['dateKey', 'tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_update_focus_task',
    description: 'Update one task within a day\'s focus plan (e.g. status: pending/active/done, actualMinutes).',
    inputSchema: {
      type: 'object',
      properties: {
        dateKey: { type: 'string', description: 'YYYY-MM-DD' },
        taskId: { type: 'string' },
        status: { type: 'string' },
        actualMinutes: { type: 'number' },
      },
      required: ['dateKey', 'taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_coach_chat',
    description: 'Talk to your business/productivity coach. By default the coach sees a summary of your current active tasks, projects, habits, knowledge base, communication profile, streak, recent wins and recommendations, so advice is grounded in reality.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        includeContext: { type: 'boolean', description: 'Include a snapshot of tasks/projects/habits/knowledge as context. Defaults to true.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_start_focus_block',
    description: 'Start a 90-minute focus block on a single task. Any previously-active block is auto-marked abandoned. Ask the user which single task they will work on before calling this, then hold them to just that task for the block.',
    inputSchema: {
      type: 'object',
      properties: { taskTitle: { type: 'string' }, taskId: { type: 'string', description: 'Optional matching MyLife task id.' } },
      required: ['taskTitle'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_end_focus_block',
    description: 'End a focus block: mark it done (counts toward the streak and weekly review) or abandoned. Omit id to end whichever block is currently active.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, status: { type: 'string', enum: ['done', 'abandoned'] } },
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_list_focus_blocks',
    description: 'List recent focus blocks (default last 7 days) with their status and duration.',
    inputSchema: { type: 'object', properties: { days: { type: 'number', description: 'How many days back to look. Defaults to 7.' } }, additionalProperties: false },
  },
  {
    name: 'mylife_get_evening_questions',
    description: 'Get 2-3 varied, non-repetitive evening check-in questions (about energy, mood, what went well/hard today) to ask the user. Follow up with mylife_save_checkin once they answer.',
    inputSchema: { type: 'object', properties: { count: { type: 'number', description: 'How many questions, 2-3. Defaults to 3.' } }, additionalProperties: false },
  },
  {
    name: 'mylife_save_checkin',
    description: 'Save the user\'s answers to an evening check-in. Counts as activity for the streak.',
    inputSchema: {
      type: 'object',
      properties: {
        dateKey: { type: 'string', description: 'YYYY-MM-DD, defaults to today' },
        answers: {
          type: 'array',
          items: { type: 'object', properties: { question: { type: 'string' }, answer: { type: 'string' } }, required: ['question', 'answer'] },
        },
      },
      required: ['answers'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_get_streak',
    description: 'Get the current streak: consecutive days with at least one completed focus block, saved check-in, or coach chat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mylife_get_weekly_review',
    description: 'Get a rollup of the last 7 days: tasks completed, overdue tasks, focus blocks started/completed and total focused minutes, wins logged, and the current streak.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mylife_add_win',
    description: 'Log a small win/accomplishment for the day, even a minor one — for later reassurance that the day wasn\'t empty.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, dateKey: { type: 'string', description: 'YYYY-MM-DD, defaults to today' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_add_recommendation',
    description: 'Save a recommendation, insight, or conclusion from this conversation so it is not lost. Retrieve later with mylife_get_snapshot or mylife_coach_chat context.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, tag: { type: 'string', description: 'Optional short category/tag.' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_get_knowledge_base',
    description: 'Get the free-form knowledge base about the user\'s projects, work, and life. Read this at the start of a new conversation to get oriented instead of asking the user to re-explain.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mylife_update_knowledge_base',
    description: 'Update the knowledge base about the user\'s projects/work/life.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append'], description: 'append adds to existing text; replace overwrites it. Defaults to append.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_get_comm_profile',
    description: 'Get the profile describing how best to communicate with this user: style, pet peeves, what helps, what to ask.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mylife_update_comm_profile',
    description: 'Update the communication profile — e.g. when the user says "remember that I don\'t like long lists in the morning", append that here so future conversations adapt.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append'], description: 'append adds to existing text; replace overwrites it. Defaults to append.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mylife_im_stuck',
    description: 'Use when the user is stuck on a task and can\'t move forward. Returns the smallest possible next action to break the stall — not motivational advice.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'What they are stuck on.' } }, required: ['task'], additionalProperties: false },
  },
];

async function mcpCallTool(env, name, args) {
  args = args || {};
  switch (name) {
    case 'mylife_get_snapshot':
      return mcpToolText(await mlLoadAll(env));
    case 'mylife_list_tasks': {
      const { tasks } = await mlLoadAll(env);
      const filtered = tasks.filter(t =>
        (!args.status || t.status === args.status) &&
        (!args.projectId || t.projectId === args.projectId));
      return mcpToolText({ tasks: filtered });
    }
    case 'mylife_create_task':
      return mcpResponseToToolResult(mlCreateTask(env, args));
    case 'mylife_update_task': {
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      const { id, ...patch } = args;
      return mcpResponseToToolResult(mlUpdateTask(env, id, patch));
    }
    case 'mylife_delete_task':
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      return mcpResponseToToolResult(mlDeleteTask(env, args.id));
    case 'mylife_bulk_create_tasks':
      return mcpResponseToToolResult(mlBulkCreateTasks(env, args));
    case 'mylife_bulk_update_tasks':
      return mcpResponseToToolResult(mlBulkUpdateTasks(env, args));
    case 'mylife_bulk_delete_tasks':
      return mcpResponseToToolResult(mlBulkDeleteTasks(env, args));
    case 'mylife_create_project':
      return mcpResponseToToolResult(mlCreateProject(env, args));
    case 'mylife_delete_project':
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      return mcpResponseToToolResult(mlDeleteProject(env, args.id));
    case 'mylife_create_priority':
      return mcpResponseToToolResult(mlCreatePriority(env, args));
    case 'mylife_update_priority': {
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      const { id, ...patch } = args;
      return mcpResponseToToolResult(mlUpdatePriority(env, id, patch));
    }
    case 'mylife_delete_priority':
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      return mcpResponseToToolResult(mlDeletePriority(env, args.id));
    case 'mylife_create_habit':
      return mcpResponseToToolResult(mlCreateHabit(env, args));
    case 'mylife_update_habit': {
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      const { id, ...patch } = args;
      return mcpResponseToToolResult(mlUpdateHabit(env, id, patch));
    }
    case 'mylife_delete_habit':
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      return mcpResponseToToolResult(mlDeleteHabit(env, args.id));
    case 'mylife_add_note':
      return mcpResponseToToolResult(mlCreateExtraLog(env, args));
    case 'mylife_delete_note':
      if (!args.id) return mcpToolText({ error: 'id required' }, true);
      return mcpResponseToToolResult(mlDeleteExtraLog(env, args.id));
    case 'mylife_set_focus_day':
      return mcpResponseToToolResult(mlSetFocusDay(env, args));
    case 'mylife_update_focus_task': {
      if (!args.dateKey || !args.taskId) return mcpToolText({ error: 'dateKey and taskId required' }, true);
      const { dateKey, taskId, ...patch } = args;
      return mcpResponseToToolResult(mlUpdateFocusTask(env, dateKey, { taskId, patch }));
    }
    case 'mylife_coach_chat': {
      if (!args.message) return mcpToolText({ error: 'message required' }, true);
      let system = MYLIFE_COACH_SYSTEM;
      if (args.includeContext !== false) {
        const snapshot = await mlLoadAll(env);
        system += `\n\nТекущий срез данных пользователя:\n${mlSnapshotSummary(snapshot)}`;
      }
      const reply = await callClaudeCoach(env, { system, user: args.message });
      await mlTouchActivity(env, todayMSK());
      return { content: [{ type: 'text', text: reply }] };
    }
    case 'mylife_start_focus_block':
      return mcpResponseToToolResult(mlStartFocusBlock(env, args));
    case 'mylife_end_focus_block':
      return mcpResponseToToolResult(mlEndFocusBlock(env, args));
    case 'mylife_list_focus_blocks': {
      const all = await kget(env, 'mylife:focus-blocks', []);
      const days = Number.isFinite(args.days) && args.days > 0 ? args.days : 7;
      const cutoff = Date.now() - days * 86400000;
      return mcpToolText({ focusBlocks: all.filter(b => b.startedAt >= cutoff) });
    }
    case 'mylife_get_evening_questions': {
      const n = [2, 3].includes(args.count) ? args.count : 3;
      return mcpToolText({ questions: mlPickCheckinQuestions(n) });
    }
    case 'mylife_save_checkin':
      return mcpResponseToToolResult(mlSaveCheckin(env, args));
    case 'mylife_get_streak': {
      const days = await kget(env, 'mylife:activity-days', []);
      return mcpToolText({ streak: mlComputeStreak(days) });
    }
    case 'mylife_get_weekly_review':
      return mcpToolText(await mlWeeklyReview(env));
    case 'mylife_add_win':
      return mcpResponseToToolResult(mlAddWin(env, args));
    case 'mylife_add_recommendation':
      return mcpResponseToToolResult(mlAddRecommendation(env, args));
    case 'mylife_get_knowledge_base':
      return mcpResponseToToolResult(mlGetTextBlob(env, 'mylife:knowledge'));
    case 'mylife_update_knowledge_base':
      if (!args.text) return mcpToolText({ error: 'text required' }, true);
      return mcpResponseToToolResult(mlUpdateTextBlob(env, 'mylife:knowledge', args));
    case 'mylife_get_comm_profile':
      return mcpResponseToToolResult(mlGetTextBlob(env, 'mylife:comm-profile'));
    case 'mylife_update_comm_profile':
      if (!args.text) return mcpToolText({ error: 'text required' }, true);
      return mcpResponseToToolResult(mlUpdateTextBlob(env, 'mylife:comm-profile', args));
    case 'mylife_life_overview': {
      const life = await lifeLoad(env);
      const cutoff = lifeAddDays(life.today, -60);
      life.moods = life.moods.filter(m => m.dateKey >= cutoff);
      life.trackers = life.trackers.map(t => ({ ...t, cubesTotal: lifeTrackerTarget(t), cubesDone: lifeTrackerDone(t), expectedByToday: lifeTrackerTarget(t, life.today) }));
      return mcpToolText(life);
    }
    case 'mylife_im_stuck': {
      if (!args.task) return mcpToolText({ error: 'task required' }, true);
      const reply = await callClaudeCoach(env, { system: MYLIFE_STUCK_SYSTEM, user: args.task });
      return { content: [{ type: 'text', text: reply }] };
    }
    default:
      return mcpToolText({ error: `Unknown tool: ${name}` }, true);
  }
}

// Generic JSON-RPC/MCP request handler shared by every remote MCP endpoint
// this Worker exposes (MyLife, video transcription, ...). Each endpoint just
// supplies its own token, tool list, tool dispatcher and serverInfo.
async function handleMcpRequest(request, env, url, { token, tokenEnvName, tools, callTool, serverInfo }) {
  if (!token) {
    return mcpJson({ error: `Server misconfigured: ${tokenEnvName} secret is not set.` }, 500);
  }
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1];
  const reqToken = bearer || url.searchParams.get('token');
  if (reqToken !== token) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  let rpc;
  try {
    rpc = await request.json();
  } catch {
    return mcpError(null, -32700, 'Parse error');
  }

  const { id, method, params } = rpc;

  // JSON-RPC notifications (no id) get no response body.
  if (id === undefined) {
    return new Response(null, { status: 202 });
  }

  try {
    switch (method) {
      case 'initialize':
        return mcpResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo,
        });
      case 'ping':
        return mcpResult(id, {});
      case 'tools/list':
        return mcpResult(id, { tools });
      case 'tools/call': {
        const result = await callTool(env, params?.name, params?.arguments);
        return mcpResult(id, result);
      }
      default:
        return mcpError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    console.error(`${serverInfo.name} MCP error:`, e);
    return mcpError(id, -32000, e.message || 'Internal error');
  }
}

async function handleMylifeMcp(request, env, url) {
  return handleMcpRequest(request, env, url, {
    token: env.MYLIFE_MCP_TOKEN,
    tokenEnvName: 'MYLIFE_MCP_TOKEN',
    tools: MCP_TOOLS,
    callTool: mcpCallTool,
    serverInfo: { name: 'mylife', title: 'MyLife', version: '1.0.0' },
  });
}

// ── Video transcription MCP server (Claude custom connector) ────────────────
// Standalone connector so it can be added in Claude separately from MyLife.
// Auth: shared secret via `VIDEO_MCP_TOKEN` (wrangler secret), passed as
// either `Authorization: Bearer <token>` or `?token=<token>` on the URL that
// goes into Claude's "Remote MCP server URL" field, e.g.
//   https://<worker-domain>/video/mcp?token=<token>

const VIDEO_MCP_TOOLS = [
  {
    name: 'transcribe_video',
    description: 'Fetches the transcript of an online video by URL (YouTube watch/shorts/youtu.be links, and other platforms Supadata supports) so its full text can be read and discussed. Returns the video title (when available) and the full transcript.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL of the video, e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...' },
      },
      required: ['url'],
    },
  },
];

async function mcpCallVideoTool(env, name, args) {
  switch (name) {
    case 'transcribe_video': {
      const videoUrl = args?.url;
      if (!videoUrl) return mcpToolText({ error: 'url required' }, true);

      let title = null;
      let result;
      try {
        const youtubeId = extractYouTubeId(videoUrl);
        const canonicalUrl = youtubeId ? `https://www.youtube.com/watch?v=${youtubeId}` : videoUrl;
        if (youtubeId) title = await fetchYouTubeTitle(youtubeId);
        result = await fetchSupadataTranscriptVerbose(env, canonicalUrl);
      } catch (e) {
        console.error('transcribe_video error:', e);
        return mcpToolText({ error: 'Failed to fetch transcript: ' + e.message }, true);
      }

      if (!result.transcript) {
        return mcpToolText({ error: result.errorDetail || 'No transcript available for this video — it may have no captions, or the URL/platform is not supported.' }, true);
      }

      const truncated = result.transcript.length > YT_MAX_TRANSCRIPT_CHARS;
      return mcpToolText({ title, url: videoUrl, truncated, transcript: truncateForClaude(result.transcript) });
    }
    default:
      return mcpToolText({ error: `Unknown tool: ${name}` }, true);
  }
}

async function handleVideoMcp(request, env, url) {
  return handleMcpRequest(request, env, url, {
    token: env.VIDEO_MCP_TOKEN,
    tokenEnvName: 'VIDEO_MCP_TOKEN',
    tools: VIDEO_MCP_TOOLS,
    callTool: mcpCallVideoTool,
    serverInfo: { name: 'video-transcription', title: 'Video Transcription', version: '1.0.0' },
  });
}

// ── Inbox (second Telegram bot) ───────────────────────────────────────────────
// A separate bot (its own token, `INBOX_TG_TOKEN`) — unlike the main bot
// above it is NOT owner-only. Two ways messages reach it, both captured into
// the same KV-backed conversations so nothing scrolls away:
//  1. Someone messages the bot's own @username directly (a plain `message`
//     update, chat = that person).
//  2. The bot is connected via Telegram (Settings → Telegram Business →
//     Chatbots → pick this bot) to the owner's *personal* account — Telegram
//     then relays every message in the owner's real private chats as a
//     `business_message` update (chat = the other party, `from` = whoever
//     actually typed it, including the owner themselves if they replied by
//     hand from their own phone — that case is only logged, never re-sent).
//     Replying to one of these through /message calls sendMessage with that
//     message's `business_connection_id`, so Telegram delivers it AS the
//     owner's own account — not as a bot message at all.
// The /message page (a static page under public/message/) lets the owner
// browse every conversation from either source, tag it to a project, leave
// notes, and reply — with no added prefix/signature on the outgoing text.
//
// Setup: `wrangler secret put INBOX_TG_TOKEN` with the second bot's token
// from @BotFather, `wrangler secret put INBOX_ACCESS_TOKEN` with any long
// random string (this guards the /message page + its API — the page will
// ask for it once and remember it in the browser), then hit
// `/debug/inbox-setwebhook?token=<TG_TOKEN>` once to register the webhook
// (this also opts into business_connection/business_message updates).
// Optionally also set INBOX_TG_WEBHOOK_SECRET (any random string) — if set,
// it's verified against Telegram's secret_token header and is also sent to
// setWebhook automatically. To connect it to the owner's personal chats,
// open Telegram → Settings → Telegram Business → Chatbots (requires
// Telegram Premium) and pick this bot there.
//
// Limitation inherent to the Telegram Bot API: a bot (and a Business
// connection) only ever receives messages sent *after* it's registered/
// connected — there is no way to pull message history from before that
// point. So conversations start capturing from the moment each is set up.

const INBOX_MAX_MESSAGES_PER_CHAT = 4000;

const INBOX_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

async function inboxTgReq(env, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.INBOX_TG_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

// INBOX_CMO_TOKEN — отдельный токен для CRM лички на воркере cmo-razbory
// (репозиторий cmo-community, страница /crm): тот же доступ к API, но его
// можно отозвать, не трогая INBOX_ACCESS_TOKEN у /message и sales CRM.
function inboxAuthOk(request, env, url) {
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1];
  const token = bearer || url.searchParams.get('token');
  if (!token) return false;
  return [env.INBOX_ACCESS_TOKEN, env.INBOX_CMO_TOKEN].some(t => t && token === t);
}

async function inboxLoadConversations(env) {
  return kget(env, 'inbox:conversations', []);
}

async function inboxSaveConversations(env, list) {
  await kset(env, 'inbox:conversations', list);
}

async function inboxLoadMessages(env, chatId) {
  return kget(env, `inbox:msgs:${chatId}`, []);
}

async function inboxSaveMessages(env, chatId, messages) {
  const trimmed = messages.length > INBOX_MAX_MESSAGES_PER_CHAT
    ? messages.slice(messages.length - INBOX_MAX_MESSAGES_PER_CHAT)
    : messages;
  await kset(env, `inbox:msgs:${chatId}`, trimmed);
}

function inboxDisplayName(chat, from) {
  if (chat?.title) return chat.title; // group/channel
  const first = from?.first_name || chat?.first_name || '';
  const last = from?.last_name || chat?.last_name || '';
  const name = `${first} ${last}`.trim();
  return name || from?.username || chat?.username || 'Без имени';
}

// Classifies a Telegram message into what the inbox UI needs: a short text
// preview plus (for media) the file_id to fetch it through the proxy below.
// `entities` (Telegram's bold/italic/link/... ranges over `text`) are kept so
// formatting survives into the /message page and the sales CRM chat view.
function inboxClassifyMessage(msg) {
  return { ...inboxClassifyMessageBase(msg), entities: msg.entities || msg.caption_entities || undefined };
}

function inboxClassifyMessageBase(msg) {
  if (msg.text) return { type: 'text', text: msg.text };
  if (msg.photo?.length) {
    const largest = msg.photo[msg.photo.length - 1];
    return { type: 'photo', text: msg.caption || '', fileId: largest.file_id };
  }
  if (msg.document) return { type: 'document', text: msg.caption || '', fileId: msg.document.file_id, fileName: msg.document.file_name || '', mimeType: msg.document.mime_type || '' };
  if (msg.voice) return { type: 'voice', text: '', fileId: msg.voice.file_id, mimeType: msg.voice.mime_type || 'audio/ogg' };
  if (msg.audio) return { type: 'audio', text: msg.caption || '', fileId: msg.audio.file_id, fileName: msg.audio.file_name || '', mimeType: msg.audio.mime_type || 'audio/mpeg' };
  if (msg.video) return { type: 'video', text: msg.caption || '', fileId: msg.video.file_id, mimeType: msg.video.mime_type || 'video/mp4' };
  if (msg.video_note) return { type: 'video_note', text: '', fileId: msg.video_note.file_id, mimeType: 'video/mp4' };
  if (msg.animation) return { type: 'animation', text: msg.caption || '', fileId: msg.animation.file_id, mimeType: 'video/mp4' };
  if (msg.sticker) return { type: 'sticker', text: msg.sticker.emoji || '', fileId: msg.sticker.is_animated || msg.sticker.is_video ? null : msg.sticker.file_id };
  if (msg.contact) return { type: 'contact', text: `${msg.contact.first_name || ''} ${msg.contact.phone_number || ''}`.trim() };
  if (msg.location) return { type: 'location', text: `${msg.location.latitude}, ${msg.location.longitude}` };
  return { type: 'other', text: '[неподдерживаемый тип сообщения]' };
}

const INBOX_TYPE_LABEL = {
  photo: '📷 Фото', document: '📎 Файл', voice: '🎤 Голосовое', audio: '🎵 Аудио',
  video: '🎬 Видео', video_note: '⭕ Видеосообщение', animation: '🎞️ GIF',
  sticker: '🖼️ Стикер', contact: '👤 Контакт', location: '📍 Локация', other: '📦 Сообщение',
};

// `msg` is a Telegram Message — either a plain update sent directly to the
// inbox bot's own chat, or (when `isBusiness`) one relayed through a
// Telegram Business connection, i.e. a message in the *owner's real personal
// chat* with someone. In the business case `msg.from` is the owner
// themselves when they replied from their own phone (not through this app)
// — that's an outgoing message we only need to log, not send.
async function inboxIngestMessage(env, msg, { isBusiness = false } = {}) {
  const chatId = String(msg.chat.id);
  const dedupKey = `inbox:dedup:${chatId}:${msg.message_id}`;
  if (await env.KV.get(dedupKey)) return;
  await env.KV.put(dedupKey, '1', { expirationTtl: 300 });

  const isOwnerMessage = isBusiness && env.OWNER_CHAT_ID && msg.from && String(msg.from.id) === String(env.OWNER_CHAT_ID);
  const direction = isOwnerMessage ? 'out' : 'in';

  const classified = inboxClassifyMessage(msg);
  const at = (msg.date ? msg.date * 1000 : Date.now());
  const entry = {
    id: `${direction}-${msg.message_id}`,
    tgMessageId: msg.message_id,
    direction,
    at,
    ...classified,
  };

  const messages = await inboxLoadMessages(env, chatId);
  messages.push(entry);
  await inboxSaveMessages(env, chatId, messages);

  const conversations = await inboxLoadConversations(env);
  let conv = conversations.find(c => c.chatId === chatId);
  const preview = entry.text || INBOX_TYPE_LABEL[entry.type] || '';
  // The other party in the chat — for a business message sent by the owner
  // themselves, `msg.from` is the owner, so fall back to `msg.chat` (which
  // Telegram Business always sets to the actual contact) for their identity.
  const peer = isOwnerMessage ? null : msg.from;
  if (!conv) {
    conv = {
      chatId,
      chatType: msg.chat.type,
      firstName: peer?.first_name || msg.chat.first_name || '',
      lastName: peer?.last_name || msg.chat.last_name || '',
      username: peer?.username || msg.chat.username || '',
      title: msg.chat.title || '',
      displayName: inboxDisplayName(msg.chat, peer),
      projectId: null,
      notes: [],
      pinned: false,
      archived: false,
      unread: 0,
      createdAt: at,
    };
    conversations.push(conv);
  } else {
    // Keep contact info fresh (username/name can change).
    conv.firstName = peer?.first_name || msg.chat.first_name || conv.firstName;
    conv.lastName = peer?.last_name || msg.chat.last_name || conv.lastName;
    conv.username = peer?.username || msg.chat.username || conv.username;
    conv.displayName = inboxDisplayName(msg.chat, peer);
    conv.archived = false; // a new message un-archives the conversation
  }
  if (isBusiness && msg.business_connection_id) conv.businessConnectionId = msg.business_connection_id;
  conv.lastMessageAt = at;
  conv.lastMessagePreview = preview.slice(0, 200);
  conv.lastDirection = direction;
  // The owner replying — whether from their own phone (this is a business
  // message echo) or, previously, through /message — means the conversation
  // no longer needs attention, so it clears unread rather than just not
  // adding to it. Telegram already shows its own native notification for
  // every one of these messages on the owner's phone, so there's no push
  // broadcast here — that would just be a duplicate alert for something
  // Telegram already told them about.
  conv.unread = isOwnerMessage ? 0 : (conv.unread || 0) + 1;

  await inboxSaveConversations(env, conversations);
  return { conv, entry };
}

// An edited version of a message we (should) already have. Keeps the
// previous content in `editHistory` rather than discarding it, so the page
// can show "изменено" plus what it used to say.
async function inboxIngestEdit(env, msg, { isBusiness = false } = {}) {
  const chatId = String(msg.chat.id);
  const messages = await inboxLoadMessages(env, chatId);
  const idx = messages.findIndex(m => m.tgMessageId === msg.message_id);
  if (idx === -1) {
    // We never saw the original (e.g. it predates this feature) — log the
    // edited version as a normal message rather than losing it entirely.
    await inboxIngestMessage(env, msg, { isBusiness });
    return;
  }

  const entry = messages[idx];
  const classified = inboxClassifyMessage(msg);
  const editedAt = msg.edit_date ? msg.edit_date * 1000 : Date.now();
  entry.editHistory = entry.editHistory || [];
  entry.editHistory.push({ text: entry.text, type: entry.type, fileId: entry.fileId, fileName: entry.fileName, at: entry.editedAt || entry.at });
  Object.assign(entry, classified);
  entry.editedAt = editedAt;
  await inboxSaveMessages(env, chatId, messages);

  if (idx === messages.length - 1) {
    const conversations = await inboxLoadConversations(env);
    const conv = conversations.find(c => c.chatId === chatId);
    if (conv) {
      conv.lastMessagePreview = (entry.text || INBOX_TYPE_LABEL[entry.type] || '').slice(0, 200);
      await inboxSaveConversations(env, conversations);
    }
  }
}

// `msg` here is a Telegram BusinessMessagesDeleted object: { chat, message_ids }.
// Entries are kept (marked `deleted`), never removed — an archive that
// survives the other side deleting their copy is the whole point.
async function inboxHandleDeletedMessages(env, msg) {
  const chatId = String(msg.chat.id);
  const messages = await inboxLoadMessages(env, chatId);
  const ids = new Set(msg.message_ids || []);
  if (!ids.size) return;
  let touchedLast = false;
  messages.forEach((m, idx) => {
    if (ids.has(m.tgMessageId)) {
      m.deletedAt = Date.now();
      if (idx === messages.length - 1) touchedLast = true;
    }
  });
  await inboxSaveMessages(env, chatId, messages);

  if (touchedLast) {
    const conversations = await inboxLoadConversations(env);
    const conv = conversations.find(c => c.chatId === chatId);
    if (conv) {
      conv.lastMessagePreview = '🗑 Сообщение удалено';
      await inboxSaveConversations(env, conversations);
    }
  }
}

async function handleInboxWebhook(request, env, ctx) {
  if (env.INBOX_TG_WEBHOOK_SECRET) {
    const hdr = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (hdr !== env.INBOX_TG_WEBHOOK_SECRET) return new Response('Forbidden', { status: 403 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('OK');
  }
  try {
    if (body.message) {
      await inboxIngestMessage(env, body.message);
    } else if (body.business_message) {
      const ingested = await inboxIngestMessage(env, body.business_message, { isBusiness: true });
      if (ingested) crmRunInBackground(ctx, crmOnInboxMessage(env, ingested.conv, ingested.entry));
    } else if (body.edited_message) {
      await inboxIngestEdit(env, body.edited_message);
    } else if (body.edited_business_message) {
      await inboxIngestEdit(env, body.edited_business_message, { isBusiness: true });
    } else if (body.deleted_business_messages) {
      await inboxHandleDeletedMessages(env, body.deleted_business_messages);
    } else if (body.business_connection) {
      // Connection created/updated/revoked (Telegram → Settings → Business →
      // Chatbots). Nothing to persist — each business_message already
      // carries its own business_connection_id — but logged for visibility.
      console.log('Inbox business_connection update:', JSON.stringify(body.business_connection));
    }
  } catch (e) {
    console.error('Inbox ingest failed:', e);
  }
  return new Response('OK');
}

function inboxConvSummary(c) {
  return {
    chatId: c.chatId, chatType: c.chatType, displayName: c.displayName,
    firstName: c.firstName, lastName: c.lastName, username: c.username, title: c.title,
    projectId: c.projectId, notes: c.notes || [], pinned: !!c.pinned, archived: !!c.archived,
    unread: c.unread || 0, createdAt: c.createdAt, lastMessageAt: c.lastMessageAt,
    lastMessagePreview: c.lastMessagePreview || '', lastDirection: c.lastDirection || 'in',
    viaBusiness: !!c.businessConnectionId,
  };
}

async function handleInboxApi(request, env, url, ctx) {
  if (!inboxAuthOk(request, env, url)) {
    return jsonResponse({ error: env.INBOX_ACCESS_TOKEN || env.INBOX_CMO_TOKEN ? 'unauthorized' : 'INBOX_ACCESS_TOKEN secret not configured' }, 401);
  }

  const parts = url.pathname.split('/').filter(Boolean); // ['message','api', resource, chatId, sub, subId]
  const resource = parts[2];

  if (resource === 'projects') {
    if (request.method === 'GET') return jsonResponse({ projects: await kget(env, 'mylife:projects', mlDefaultProjects()) });
    if (request.method === 'POST') return mlCreateProject(env, await readJson(request));
  }

  if (resource === 'conversations') {
    const chatId = parts[3];

    if (!chatId && request.method === 'GET') {
      const conversations = await inboxLoadConversations(env);
      // Self-heal stale unread counts left over from before replying by
      // hand cleared them (see inboxIngestMessage) — if the owner sent the
      // last message, nothing is actually waiting on them.
      let healed = false;
      for (const c of conversations) {
        if (c.lastDirection === 'out' && c.unread) { c.unread = 0; healed = true; }
      }
      if (healed) await inboxSaveConversations(env, conversations);
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      let list = conversations;
      if (q) {
        list = list.filter(c => (c.displayName || '').toLowerCase().includes(q)
          || (c.username || '').toLowerCase().includes(q)
          || (c.lastMessagePreview || '').toLowerCase().includes(q));
      }
      const totalUnread = conversations.reduce((s, c) => s + (c.unread || 0), 0);
      list = list.slice().sort((a, b) => {
        if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
        return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
      });
      return jsonResponse({ conversations: list.map(inboxConvSummary), totalUnread });
    }

    if (!chatId) return jsonResponse({ error: 'not found' }, 404);

    const conversations = await inboxLoadConversations(env);
    const conv = conversations.find(c => c.chatId === chatId);
    if (!conv) return jsonResponse({ error: 'conversation not found' }, 404);
    const sub = parts[4];

    if (!sub && request.method === 'GET') {
      return jsonResponse({ conversation: inboxConvSummary(conv) });
    }

    if (!sub && request.method === 'PATCH') {
      const patch = await readJson(request);
      if ('projectId' in patch) conv.projectId = patch.projectId || null;
      if ('pinned' in patch) conv.pinned = !!patch.pinned;
      if ('archived' in patch) conv.archived = !!patch.archived;
      await inboxSaveConversations(env, conversations);
      return jsonResponse({ conversation: inboxConvSummary(conv) });
    }

    if (!sub && request.method === 'DELETE') {
      const next = conversations.filter(c => c.chatId !== chatId);
      await inboxSaveConversations(env, next);
      await env.KV.delete(`inbox:msgs:${chatId}`);
      return jsonResponse({ ok: true });
    }

    if (sub === 'read' && request.method === 'POST') {
      conv.unread = 0;
      await inboxSaveConversations(env, conversations);
      return jsonResponse({ ok: true });
    }

    if (sub === 'messages' && request.method === 'GET') {
      const all = await inboxLoadMessages(env, chatId);
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '60', 10) || 60, 300);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
      const end = all.length - offset;
      const start = Math.max(end - limit, 0);
      const page = start < end ? all.slice(start, end) : [];
      return jsonResponse({ messages: page, total: all.length, hasMore: start > 0 });
    }

    if (sub === 'send' && request.method === 'POST') {
      if (!env.INBOX_TG_TOKEN) return jsonResponse({ error: 'INBOX_TG_TOKEN secret not configured' }, 503);
      const body = await readJson(request);
      const text = (body.text || '').trim();
      // `html` (Telegram's HTML subset: <b>, <i>, <u>, <s>, <code>, <pre>,
      // <a href>, <tg-spoiler>, <blockquote>) keeps formatting — the sales
      // CRM's composer sends this; plain `text` still works for /message.
      const html = typeof body.html === 'string' ? body.html.trim() : '';
      if (!text && !html) return jsonResponse({ error: 'empty text' }, 400);
      // Via a Telegram Business connection this is sent AS the owner's real
      // account (indistinguishable from typing it by hand); otherwise it
      // goes out as the inbox bot itself.
      const sendParams = html ? { chat_id: chatId, text: html, parse_mode: 'HTML' } : { chat_id: chatId, text };
      if (conv.businessConnectionId) sendParams.business_connection_id = conv.businessConnectionId;
      const res = await inboxTgReq(env, 'sendMessage', sendParams);
      if (!res.ok) return jsonResponse({ error: res.description || 'send failed' }, 502);
      if (conv.businessConnectionId) {
        // Telegram Business echoes our own send back through the webhook as
        // a business_message — pre-mark it deduped so it isn't logged twice.
        await env.KV.put(`inbox:dedup:${chatId}:${res.result.message_id}`, '1', { expirationTtl: 300 });
      }

      const messages = await inboxLoadMessages(env, chatId);
      const at = Date.now();
      const sentText = res.result.text || text;
      const entry = { id: `out-${res.result.message_id}`, tgMessageId: res.result.message_id, direction: 'out', type: 'text', text: sentText, entities: res.result.entities, at };
      messages.push(entry);
      await inboxSaveMessages(env, chatId, messages);

      conv.lastMessageAt = at;
      conv.lastMessagePreview = sentText.slice(0, 200);
      conv.lastDirection = 'out';
      conv.archived = false;
      conv.unread = 0;
      await inboxSaveConversations(env, conversations);
      // This send never comes back through the webhook (deduped above), so
      // hand it to the CRM sync here instead.
      crmRunInBackground(ctx, crmOnInboxMessage(env, conv, entry));

      return jsonResponse({ message: entry });
    }

    if (sub === 'notes' && request.method === 'POST') {
      const body = await readJson(request);
      const text = (body.text || '').trim();
      if (!text) return jsonResponse({ error: 'empty text' }, 400);
      const note = { id: randomToken(), text, at: Date.now() };
      conv.notes = conv.notes || [];
      conv.notes.push(note);
      await inboxSaveConversations(env, conversations);
      return jsonResponse({ note });
    }

    if (sub === 'notes' && parts[5] && request.method === 'DELETE') {
      conv.notes = (conv.notes || []).filter(n => n.id !== parts[5]);
      await inboxSaveConversations(env, conversations);
      return jsonResponse({ ok: true });
    }
  }

  if (resource === 'media' && request.method === 'GET') {
    const chatId = parts[3];
    const msgId = parts[4];
    if (!chatId || !msgId) return new Response('Not found', { status: 404 });
    const messages = await inboxLoadMessages(env, chatId);
    const entry = messages.find(m => m.id === msgId);
    if (!entry?.fileId) return new Response('Not found', { status: 404 });
    try {
      const fileRes = await inboxTgReq(env, 'getFile', { file_id: entry.fileId });
      const filePath = fileRes?.result?.file_path;
      if (!filePath) return new Response('Not found', { status: 404 });
      const fileFetch = await fetch(`https://api.telegram.org/file/bot${env.INBOX_TG_TOKEN}/${filePath}`);
      if (!fileFetch.ok) return new Response('Not found', { status: 404 });
      const headers = new Headers();
      headers.set('Content-Type', entry.mimeType || fileFetch.headers.get('Content-Type') || 'application/octet-stream');
      headers.set('Cache-Control', 'private, max-age=86400');
      if (entry.fileName) headers.set('Content-Disposition', `inline; filename="${entry.fileName.replace(/"/g, '')}"`);
      return new Response(fileFetch.body, { headers });
    } catch (e) {
      console.error('Inbox media proxy failed:', e);
      return new Response('Error', { status: 500 });
    }
  }

  return jsonResponse({ error: 'not found' }, 404);
}

// ── Inbox → agency sales CRM (cantor-agency-web /sales-crm) ──────────────────
// The owner talks to every sales lead from their personal Telegram, which
// reaches this worker through the Business connection above. This keeps the
// agency's sales CRM in step with those chats:
//  - on every message in a personal chat: the CRM row's "last message" is
//    refreshed right away (no AI) — if that chat is already a CRM row, or a
//    row has this person's @username (it gets linked on the spot);
//  - once a dialog has been quiet for CRM_QUIET_MS, the */5 cron hands the
//    last messages to the AI (same Workers AI Llama as the rest of this bot):
//      · already in the CRM → the AI moves the lead's status and rewrites its
//        next step + next-action date from what was just said;
//      · not in the CRM → the AI decides whether this is a (prospective)
//        agency client — Avito, the agency's services, launching promotion —
//        and if so the row is created in the CRM (group НОВЫЕ). Other topics
//        (friends, staff, contractors, spam) are never sent to the CRM.
//  - a row the owner deletes in the CRM is never auto-created again.
// The CRM side (auth, matching, history) is handleSalesCrmTgSync in
// cantor-agency-web/_worker.js. Replies typed in the CRM come back through
// /message/api/conversations/<chatId>/send above.
//
// Setup: `wrangler secret put CRM_SYNC_SECRET` — any long random string, the
// same value as the SALESCRM_SYNC_SECRET secret on the "mainweb" worker. Not
// set = this whole feature is inert. CRM_API_BASE (optional var) overrides
// the CRM worker's origin. /debug/crm-backfill?token=<TG_TOKEN> queues every
// existing personal chat for one pass (the cron works through it gradually).

const CRM_API_BASE_DEFAULT = 'https://mainweb.oxion-ezhkov.workers.dev';
const CRM_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const CRM_QUIET_MS = 90 * 1000;          // wait for a burst of messages to settle before the AI reads it
const CRM_MAX_CHATS_PER_RUN = 6;         // keeps one cron run well inside the subrequest limit
const CRM_TRANSCRIPT_MESSAGES = 30;
const CRM_TRANSCRIPT_MAX_CHARS = 9000;
const CRM_CLASSIFY_MAX_CHECKS = 6;       // a chat judged "not a client" this many times stops being re-checked
const CRM_CLASSIFY_MIN_NEW_MESSAGES = 2; // ...and is only re-checked after this many new messages
const CRM_STATUSES = ['Первое сообщение', 'Вопросы', 'Формат', 'Оффер', 'Игнор', 'Отложенный спрос', 'Отказ', 'Продажа'];
const CRM_WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

function crmEnabled(env) {
  return !!env.CRM_SYNC_SECRET;
}

// Only the owner's real one-to-one chats (via Business) — not groups, and not
// people who wrote to the inbox bot's own @username.
function crmIsCandidate(conv) {
  return !!(conv && conv.businessConnectionId && conv.chatType === 'private');
}

function crmRunInBackground(ctx, promise) {
  const guarded = promise.catch(e => console.error('CRM sync failed:', e));
  if (ctx?.waitUntil) ctx.waitUntil(guarded);
}

async function crmSyncCall(env, payload) {
  const res = await fetch(`${env.CRM_API_BASE || CRM_API_BASE_DEFAULT}/api/salescrm/tg/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sync-secret': env.CRM_SYNC_SECRET },
    body: JSON.stringify(payload),
  });
  if (payload.archive && res.headers.get('X-Sales-Archive-Version') !== '1') throw new Error('archive_receiver_unavailable');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`CRM sync ${res.status}: ${data.error || ''}`);
  return data;
}

async function crmChatPayload(env,conv,list) {
  const username = String(conv.username || '').toLowerCase();
  const conversations = list || await inboxLoadConversations(env);
  const unique = username && !conversations.some(c=>String(c.chatId)!==String(conv.chatId) && String(c.username||'').toLowerCase()===username);
  return {id:conv.chatId,username:unique?username:'',name:conv.displayName||'',chatType:'private'};
}

function crmLastMessagePayload(entry) {
  const label = entry.type !== 'text' ? INBOX_TYPE_LABEL[entry.type] || '' : '';
  const text = [label, entry.text || ''].filter(Boolean).join(' ');
  return { text: text.slice(0, 400), at: entry.at, direction: entry.direction, type: entry.type };
}

async function crmOnInboxMessage(env, conv, entry) {
  if (!crmEnabled(env) || !crmIsCandidate(conv) || !await crmOwnerConnection(env,conv.businessConnectionId)) return;
  const stateKey = `crmsync:state:${conv.chatId}`;
  const state = await kget(env, stateKey, {});
  if (state.dismissed) return;
  await kset(env, `crmsync:dirty:${conv.chatId}`, {at:Date.now()}, {expirationTtl:7*86400});
  const { client, dismissed } = await crmSyncCall(env, { chat: await crmChatPayload(env,conv), lastMessage: crmLastMessagePayload(entry) });
  if (dismissed) {
    await kset(env, stateKey, { ...state, dismissed: true, clientId: null });
    return;
  }
  if ((client?.id || null) !== (state.clientId || null)) {
    state.clientId = client?.id || null;
    await kset(env, stateKey, state);
  }
}

function crmMskDate(ms) {
  return new Date(ms + TZ_OFFSET * 3600 * 1000);
}

function crmTranscript(messages) {
  const lines = messages.map(m => {
    const d = crmMskDate(m.at);
    const when = `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
    const who = m.direction === 'out' ? 'Я' : 'Клиент';
    const label = m.type !== 'text' ? INBOX_TYPE_LABEL[m.type] || '' : '';
    const body = [label, m.text || ''].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 500);
    return `[${when}] ${who}: ${body}`;
  });
  const out = lines.join('\n');
  return out.length > CRM_TRANSCRIPT_MAX_CHARS ? out.slice(-CRM_TRANSCRIPT_MAX_CHARS) : out;
}

async function crmAiJson(env, system, user) {
  const result = await env.AI.run(CRM_AI_MODEL, {
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: 400,
    temperature: 0.1,
  });
  const raw = typeof result?.response === 'string' ? result.response : JSON.stringify(result?.response ?? '');
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

const CRM_CLASSIFY_SYSTEM = `Ты — фильтр диалогов для CRM продаж агентства Cantor Agency. Агентство продвигает бизнес клиентов на Авито: ведение аккаунта и объявлений, продвижение и реклама на Авито, запуск продвижения; также продаёт другие услуги агентства по продвижению.
Владелец агентства («Я») переписывается в личном Telegram со всеми подряд: с клиентами, друзьями, семьёй, сотрудниками, подрядчиками.
Реши, является ли собеседник текущим или потенциальным КЛИЕНТОМ агентства — то есть обсуждается ли продвижение ЕГО бизнеса на Авито, услуги агентства для него, запуск продвижения, стоимость, формат или условия работы с агентством.
НЕ клиент: личные и бытовые темы, друзья и семья, сотрудники и подрядчики агентства (рабочие задачи по чужим проектам, отчёты, зарплата), люди, продающие что-то владельцу, спам и рассылки. Если непонятно — relevant=false.
Ответь строго одним JSON-объектом без пояснений и без markdown:
{"relevant": true или false, "confidence": число от 0 до 1, "reason": "одна короткая фраза по-русски: о чём диалог"}`;

async function crmClassify(env, conv, transcript) {
  const who = `${conv.displayName || 'Без имени'}${conv.username ? ` (@${conv.username})` : ''}`;
  const verdict = await crmAiJson(env, CRM_CLASSIFY_SYSTEM, `Собеседник: ${who}\n\nПереписка («Я» — владелец агентства):\n${transcript}`);
  if (!verdict) return null;
  const confidence = Number(verdict.confidence);
  return {
    relevant: verdict.relevant === true && (!Number.isFinite(confidence) || confidence >= 0.6),
    reason: String(verdict.reason || '').slice(0, 200),
  };
}

function crmAnalyzeSystem(now) {
  const d = crmMskDate(now);
  const today = d.toISOString().slice(0, 10);
  return `Ты ведёшь CRM продаж агентства Cantor Agency (продвижение бизнеса на Авито). По переписке владельца агентства («Я») с клиентом в Telegram обнови карточку клиента.
Этап (status) — ровно одно значение из списка:
- "Первое сообщение" — контакт только начался, задачу клиента ещё не обсуждали
- "Вопросы" — выясняем задачу клиента, клиент задаёт вопросы, собираем информацию
- "Формат" — обсуждаем формат работы: созвон или встреча, тариф, условия, что входит
- "Оффер" — клиенту отправлено коммерческое предложение или названа цена, ждём решения
- "Игнор" — клиент несколько дней не отвечает на наши последние сообщения
- "Отложенный спрос" — клиенту интересно, но он просит вернуться позже
- "Отказ" — клиент явно отказался
- "Продажа" — клиент согласился и оплатил или подтвердил старт работы
nextAction — следующая задача владельца по клиенту, коротко, до 80 символов, например: "Созвон в четверг в 15:00", "Прислать КП", "Спросить решение по офферу", "Ждать ответа клиента".
nextActionDate — дата этой задачи в формате ГГГГ-ММ-ДД, не раньше сегодняшней. Если договорились о конкретном дне — этот день. Если ждём ответа клиента — через 2 дня после последнего сообщения. Если клиент просил вернуться позже — эта дата. Для "Отказ" — пустая строка.
Сегодня ${today}, ${CRM_WEEKDAYS[d.getUTCDay()]} (московское время). Опирайся прежде всего на последние сообщения. Не возвращай этап назад без явной причины в переписке.
Ответь строго одним JSON-объектом без пояснений и без markdown:
{"status": "...", "nextAction": "...", "nextActionDate": "ГГГГ-ММ-ДД или пустая строка"}`;
}

async function crmAnalyze(env, client, transcript) {
  const now = Date.now();
  const card = client
    ? `Текущая карточка: этап «${client.status}», задача «${client.nextAction || '—'}», дата задачи ${client.nextActionDate || '—'}, комментарий: ${(client.comment || '—').slice(0, 300)}`
    : 'Карточки ещё нет — клиент новый.';
  const result = await crmAiJson(env, crmAnalyzeSystem(now), `${card}\n\nПереписка («Я» — владелец агентства):\n${transcript}`);
  if (!result) return null;
  const today = crmMskDate(now).toISOString().slice(0, 10);
  const update = {};
  if (CRM_STATUSES.includes(result.status)) update.status = result.status;
  if (typeof result.nextAction === 'string' && result.nextAction.trim()) update.nextAction = result.nextAction.trim().slice(0, 120);
  const date = String(result.nextActionDate ?? '').trim();
  if (date === '' && update.status === 'Отказ') update.nextActionDate = '';
  else if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date >= today) update.nextActionDate = date;
  return Object.keys(update).length ? update : null;
}

async function crmProcessChat(env, chatId) {
  const conv = (await inboxLoadConversations(env)).find(c => c.chatId === chatId);
  if (!crmIsCandidate(conv) || !await crmOwnerConnection(env,conv.businessConnectionId)) return;
  const stateKey = `crmsync:state:${chatId}`;
  const state = await kget(env, stateKey, {});
  if (state.dismissed) return;
  const messages = (await inboxLoadMessages(env, chatId)).filter(m => !m.deletedAt);
  if (!messages.length) return;
  const last = messages[messages.length - 1];
  if (state.analyzedMessageId === last.id) return; // nothing new since the last pass (e.g. only an edit)

  const chat = await crmChatPayload(env,conv);
  const lastMessage = crmLastMessagePayload(last);
  const { client, dismissed, ambiguous } = await crmSyncCall(env, { chat, lastMessage });
  if (ambiguous) return;
  if (dismissed) {
    await kset(env, stateKey, { ...state, dismissed: true, clientId: null });
    return;
  }

  let reason = '';
  if (!client) {
    if ((state.checks || 0) >= CRM_CLASSIFY_MAX_CHECKS) return;
    if (state.checkedCount && messages.length - state.checkedCount < CRM_CLASSIFY_MIN_NEW_MESSAGES) return;
    const verdict = await crmClassify(env, conv, crmTranscript(messages.slice(-CRM_TRANSCRIPT_MESSAGES)));
    state.checks = (state.checks || 0) + 1;
    state.checkedCount = messages.length;
    state.lastVerdict = verdict;
    if (!verdict?.relevant) {
      await kset(env, stateKey, state);
      return;
    }
    reason = verdict.reason;
  }

  const update = await crmAnalyze(env, client, crmTranscript(messages.slice(-CRM_TRANSCRIPT_MESSAGES)));
  const payload = { chat, lastMessage };
  if (update) payload.update = update;
  if (!client) Object.assign(payload, { create: true, reason });
  const res = await crmSyncCall(env, payload);
  if (res.dismissed) state.dismissed = true;
  state.clientId = res.client?.id || null;
  state.analyzedMessageId = last.id;
  await kset(env, stateKey, state);
}

async function crmProcessQueue(env) {
  if (!crmEnabled(env)) return;
  const list = await env.KV.list({ prefix: 'crmsync:dirty:' });
  let processed = 0;
  for (const key of list.keys) {
    if (processed >= CRM_MAX_CHATS_PER_RUN) break;
    const mark = await kget(env, key.name, null);
    if (!mark) continue;
    if (Date.now() - (mark.at || 0) < CRM_QUIET_MS) continue;
    processed++;
    const chatId = key.name.slice('crmsync:dirty:'.length);
    try {
      await crmProcessChat(env, chatId);
    } catch (e) {
      console.error('CRM sync deferred');
      continue;
    }
    // A message that arrived mid-run re-marked the chat — leave that for the next run.
    const after = await kget(env, key.name, null);
    if (after && after.at === mark.at) await env.KV.delete(key.name);
  }
}

// Keep the CRM-specific owner credential distinct from the separate CMO inbox token.
// No personal messages are returned from session checks.
async function crmPrivateBridge(request, env, action) {
  const credential = request.headers.get('Authorization') || '';
  if (action === 'sync-auth') {
    if (request.method !== 'POST' || !env.CRM_SYNC_SECRET ||
        request.headers.get('x-sync-secret') !== env.CRM_SYNC_SECRET) return new Response(null, {status:401});
    return new Response(null, {status:204});
  }
  if (!env.INBOX_ACCESS_TOKEN || credential !== 'Bearer ' + env.INBOX_ACCESS_TOKEN) {
    return new Response(null, {status:401});
  }
  if (action === 'session' && request.method === 'GET') {
    const status = await kget(env, 'crmsync:archive:v1', {});
    return Response.json({state:status.state || 'waiting', total:status.total ?? null,
      completedAt:status.completedAt || null, scanned:status.scanned || 0},
      {headers:{'Cache-Control':'no-store'}});
  }
  if (action === 'linked' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!Array.isArray(body?.chatIds) || body.chatIds.length > 2000) return new Response(null, {status:400});
    const ids = new Set(body.chatIds.map(String));
    const conversations = [];
    for (const c of await inboxLoadConversations(env)) {
      if (!ids.has(String(c.chatId)) || !crmIsCandidate(c) || !await crmOwnerConnection(env, c.businessConnectionId)) continue;
      conversations.push({chatId:String(c.chatId), unread:c.lastDirection === 'out' ? 0 : Number(c.unread) || 0,
        lastMessageAt:c.lastMessageAt, lastMessagePreview:String(c.lastMessagePreview || '').slice(0,200),lastDirection:c.lastDirection});
    }
    return Response.json({conversations}, {headers:{'Cache-Control':'no-store'}});
  }
  return new Response(null, {status:404});
}

// Verify provenance with Telegram, including archives where the connection update itself predates this release.
const crmConnectionChecks = new Map();
async function crmOwnerConnection(env, connectionId) {
  if (!connectionId || !env.OWNER_CHAT_ID) return false;
  const key = String(env.OWNER_CHAT_ID) + ':' + connectionId;
  const cached = crmConnectionChecks.get(key);
  if (cached?.expires > Date.now()) return cached.verified;
  const result = await inboxTgReq(env, 'getBusinessConnection', {business_connection_id:connectionId});
  if (!result.ok) throw new Error('telegram_connection_verification_unavailable');
  const verified = String(result.result?.user?.id) === String(env.OWNER_CHAT_ID);
  if (crmConnectionChecks.size >= 128) crmConnectionChecks.clear();
  crmConnectionChecks.set(key,{verified,expires:Date.now()+3600000});
  return verified;
}

async function crmReconcileArchive(env) {
  if (!crmEnabled(env)) return;
  const key = 'crmsync:archive:v1';
  const state = await kget(env, key, {});
  if (state.state === 'complete' && state.completedAt && Date.now() - state.completedAt < 3600000) return;
  const chats = (await inboxLoadConversations(env)).filter(crmIsCandidate)
    .sort((a,b) => String(a.chatId).localeCompare(String(b.chatId),'en'));
  const batch = chats.filter(c => !state.after || String(c.chatId).localeCompare(state.after,'en') > 0).slice(0,10);
  let scanned = state.after ? state.scanned || 0 : 0;
  let after = state.after || '';
  try {
    for (const conv of batch) {
      if (await crmOwnerConnection(env,conv.businessConnectionId)) {
        const messages = (await inboxLoadMessages(env, conv.chatId)).filter(m => !m.deletedAt);
        const last = messages.at(-1);
        // Link by identity first; only unknown chats need candidate classification.
        const chat = await crmChatPayload(env,conv,chats);
        const lastMessage = last ? crmLastMessagePayload(last) : null;
        const linked = await crmSyncCall(env,{chat,lastMessage,archive:true});
        if (!linked.client && !linked.dismissed && !linked.ambiguous && messages.length) {
          const stamp = [last.id,last.editedAt || last.at,messages.length].join(':');
          const inspectedKey = 'crmsync:archive-scan:v1:' + conv.chatId;
          if (await kget(env,inspectedKey) !== stamp) {
            // Inspect the entire retained history, using bounded requests. Store only approved
            // candidate evidence in the CRM, never a second copy of the complete inbox.
            const afterChat=String(conv.chatId);
            const evidence = messages.filter(m => m.text && !['location','contact'].includes(m.type));
            const position = state.partial?.chatId === afterChat && state.partial.stamp === stamp ? state.partial.offset : 0;
            let iterations=0;
            for (let i=position;i<evidence.length;i+=71) {
              if (iterations++ >= 3) {
                await kset(env,key,{state:'running',after,scanned,total:chats.length,completedAt:state.completedAt || null,
                  partial:{chatId:afterChat,stamp,offset:i}});
                return;
              }
              const slice=evidence.slice(i,i+75).map(m => ({id:m.id,at:m.at,direction:m.direction,text:String(m.text).slice(0,1200)}));
              const result=await crmSyncCall(env,{chat,evidence:slice,archive:true});
              if (result.queued || result.dismissed || result.client) break;
            }
            await kset(env,inspectedKey,stamp);
          }
        }
      }
      scanned++;
      after=String(conv.chatId);
    }
    const done = batch.length < 10 || after === String(chats.at(-1)?.chatId || '');
    await kset(env,key,{state:done?'complete':'running',after:done?'':after,total:chats.length,scanned,
      completedAt:done?Date.now():state.completedAt || null});
  } catch {
    // Committed peers stay processed. Infra failures retry from the failed peer next tick.
    await kset(env,key,{state:'retrying',after,total:chats.length,scanned,partial:state.partial || null,completedAt:state.completedAt || null});
  }
}

// ── Zoom → Telegram (recording + transcript) ─────────────────────────────────
// One or more independent Zoom accounts, each with its own Server-to-Server
// OAuth app and its own webhook Secret Token, all feeding the same Telegram
// bot. Configured entirely via the ZOOM_ACCOUNTS_JSON secret — no code
// changes needed to add/remove an account. See wrangler.toml for the format
// and for what to put in each Zoom app's Event Subscriptions.
//
// Per account, Event Subscriptions' endpoint URL must be:
//   https://<worker-domain>/zoom/webhook/<label>
// (a separate URL per account, matching that account's `label` — this is how
// the worker knows which webhook_secret_token to verify the request with,
// including during Zoom's URL-validation handshake).
// Subscribe to: "Recording Completed" and "All Recordings have completed
// Transcription" (recording.transcript_completed).
//
// Only recording.transcript_completed actually sends to Telegram — its
// payload already carries every recording file, transcript included, so
// there's no need to correlate two separate events. recording.completed is
// just logged (useful for wrangler tail while wiring up a new account).

function getZoomAccounts(env) {
  return parseZoomAccounts(env).accounts;
}

// Returns both the parsed accounts and, on failure, why — used by getZoomAccounts
// (which only needs the list) and by /debug/zoom-accounts (which needs the reason).
function parseZoomAccounts(env) {
  if (!env.ZOOM_ACCOUNTS_JSON) return { accounts: [], error: 'ZOOM_ACCOUNTS_JSON secret is not set' };
  try {
    const arr = JSON.parse(env.ZOOM_ACCOUNTS_JSON);
    if (!Array.isArray(arr)) return { accounts: [], error: 'ZOOM_ACCOUNTS_JSON must be a JSON array' };
    return { accounts: arr, error: null };
  } catch (e) {
    console.error('Invalid ZOOM_ACCOUNTS_JSON:', e);
    return { accounts: [], error: 'Invalid JSON: ' + e.message };
  }
}

function bytesToHex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  return bytesToHex(await hmacSha256(enc.encode(secret), enc.encode(message)));
}

async function getZoomAccessToken(env, account) {
  const cacheKey = `zoom:token:${account.label}`;
  const cached = await kget(env, cacheKey, null);
  if (cached && cached.expiresAt > Date.now() + 60000) return cached.token;

  const basic = btoa(`${account.client_id}:${account.client_secret}`);
  const res = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(account.account_id)}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!res.ok) throw new Error(`Zoom OAuth ${res.status}: ${await res.text().catch(() => '')}`);

  const data = await res.json();
  const expiresIn = data.expires_in || 3600;
  const expiresAt = Date.now() + expiresIn * 1000;
  await kset(env, cacheKey, { token: data.access_token, expiresAt }, { expirationTtl: Math.max(60, expiresIn - 60) });
  return data.access_token;
}

// Zoom recording file downloads accept several kinds of auth, and which one
// actually works differs by account/app setup: the short-lived
// `download_token` from the webhook payload (as ?access_token=), or the
// account's S2S OAuth token (as a Bearer header, or as ?access_token=). Try
// each in turn — one at a time, no sleeps, so a whole pass stays well inside
// the 30s waitUntil budget the webhook path gets; retrying a failed pass is
// the every-5-minute cron's job (see checkPendingZoomTranscripts), not this
// function's. Previously this retried a single method with 5/10/15s sleeps,
// which on a persistent failure blew through those 30s and got the Worker
// killed before it could even report the error.
//
// A 200 isn't enough on its own: a rejected token can come back as a 200
// HTML sign-in page, so the body has to actually look like WebVTT.
const ZOOM_DOWNLOAD_TIMEOUT_MS = 8000;

function withAccessToken(url, token) {
  const u = new URL(url);
  u.searchParams.set('access_token', token);
  return u.toString();
}

async function downloadZoomTranscript(env, account, downloadUrl, downloadToken) {
  const methods = [];
  if (downloadToken) methods.push(['download_token', () => fetch(withAccessToken(downloadUrl, downloadToken), { signal: AbortSignal.timeout(ZOOM_DOWNLOAD_TIMEOUT_MS) })]);
  let oauthToken = null;
  let oauthError = null;
  try {
    oauthToken = await getZoomAccessToken(env, account);
  } catch (e) {
    oauthError = e;
  }
  if (oauthToken) {
    methods.push(['oauth-header', () => fetch(downloadUrl, { headers: { Authorization: `Bearer ${oauthToken}` }, signal: AbortSignal.timeout(ZOOM_DOWNLOAD_TIMEOUT_MS) })]);
    methods.push(['oauth-query', () => fetch(withAccessToken(downloadUrl, oauthToken), { signal: AbortSignal.timeout(ZOOM_DOWNLOAD_TIMEOUT_MS) })]);
  }

  const errors = [];
  if (oauthError) errors.push(`oauth: ${oauthError.message || oauthError}`);
  for (const [name, run] of methods) {
    try {
      const res = await run();
      const body = await res.text();
      if (res.ok && /-->/.test(body) && /^﻿?\s*WEBVTT/.test(body)) return body;
      errors.push(`${name}: ${res.status} ${res.headers.get('content-type') || ''} ${body.slice(0, 120).replace(/\s+/g, ' ')}`.trim());
    } catch (e) {
      errors.push(`${name}: ${e.message || e}`);
    }
  }
  throw new Error(errors.join(' | ') || 'no download method available');
}

// Strips VTT cue numbers/timestamps/tags, keeping just the spoken text (Zoom's
// transcript cues are usually already "Speaker Name: text").
function vttToText(vtt) {
  const out = [];
  for (const rawLine of vtt.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === 'WEBVTT') continue;
    if (/^\d+$/.test(line)) continue; // cue index
    if (line.includes('-->')) continue; // timestamp range
    out.push(line.replace(/<[^>]+>/g, ''));
  }
  return out.join('\n');
}

// Zoom's Report/Dashboard participant-list APIs need a Business+ plan, so on
// Pro accounts the only source of speaker names is the transcript itself —
// its cues are normally "Speaker Name: text", so pull the unique names out.
function extractSpeakers(text) {
  const names = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(/^([^:<>]{1,60}):\s/);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      names.push(m[1].trim());
    }
  }
  return names;
}

// ── Meeting transcript → decisions summary via Claude Code Routine ──────────
// A document sent to the bot (e.g. a Zoom transcript .txt/.vtt downloaded and
// re-uploaded, or forwarded from another chat) fires a Claude Code Remote
// Routine (its "Call via API" trigger — see Routine "Zoom transcript →
// decisions summary" on claude.ai/code) that does the actual summarizing
// into the "Имя — решения (дд.мм.гггг)" protocol format itself — no
// Anthropic API key needed on the Worker side. The Worker's job is just
// plumbing: stash the transcript behind a short-lived fetch URL, fire the
// Routine with that URL plus a callback URL + one-time secret, and relay
// whatever the Routine posts back to Telegram.
//
// Secrets required: CCR_TRIGGER_URL, CCR_TRIGGER_TOKEN — the endpoint URL and
// bearer token shown on that Routine's "Call via API" trigger settings.

const TRANSCRIPT_EXT_RE = /\.(txt|vtt|srt)$/i;
const TRANSCRIPT_TTL_SECONDS = 900; // 15 min — plenty for the Routine to fetch + summarize

function randomToken() {
  return crypto.randomUUID().replace(/-/g, '');
}

// The Routine's "Call via API" trigger is a dedicated fire endpoint
// (POST /v1/claude_code/routines/<id>/fire), not a Messages-API call — it
// takes a single {"text": "..."} body appended as an extra user turn after
// the Routine's stored prompt (same semantics as the MCP fire_trigger tool's
// `text` param), and requires the anthropic-beta header shown in the UI's
// own curl example alongside anthropic-version. The Routine's stored prompt
// is written to expect that appended text to be a JSON string with
// transcript_url/chat_id/callback_url/callback_secret.
async function fireCcrRoutine(env, payload) {
  const res = await fetch(env.CCR_TRIGGER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.CCR_TRIGGER_TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'experimental-cc-routine-2026-04-01',
    },
    body: JSON.stringify({ text: JSON.stringify(payload) }),
  });
  return res;
}

async function tgGetFileText(env, fileId) {
  const fileRes = await tgReq(env, 'getFile', { file_id: fileId });
  const filePath = fileRes?.result?.file_path;
  if (!filePath) throw new Error(fileRes?.description || 'getFile failed');
  const res = await fetch(`https://api.telegram.org/file/bot${env.TG_TOKEN}/${filePath}`);
  if (!res.ok) throw new Error(`file download ${res.status}`);
  return res.text();
}

async function handleTranscriptDocument(env, msg, origin) {
  const chatId = String(msg.chat.id);
  const filename = msg.document.file_name || '';

  if (!TRANSCRIPT_EXT_RE.test(filename) && msg.document.mime_type !== 'text/plain') {
    await send(env, '📎 Файл получил, но саммари делаю только из текстовых транскрипций (.txt / .vtt / .srt).', {}, chatId);
    return;
  }

  if (!env.CCR_TRIGGER_URL || !env.CCR_TRIGGER_TOKEN) {
    await send(env, '⚠️ Саммари встреч не настроено — нет секретов CCR_TRIGGER_URL / CCR_TRIGGER_TOKEN.', {}, chatId);
    return;
  }

  let text;
  try {
    text = await tgGetFileText(env, msg.document.file_id);
  } catch (e) {
    console.error('Transcript file download failed:', e);
    await send(env, '⚠️ Не смог скачать файл.', {}, chatId);
    return;
  }

  const clean = /^WEBVTT/.test(text.trim()) ? vttToText(text) : text;

  const key = randomToken();
  const callbackSecret = randomToken();
  await env.KV.put(`transcript:${key}`, clean, { expirationTtl: TRANSCRIPT_TTL_SECONDS });
  await kset(env, `transcript-cb:${key}`, { secret: callbackSecret, chatId }, { expirationTtl: TRANSCRIPT_TTL_SECONDS });

  try {
    const res = await fireCcrRoutine(env, {
      transcript_url: `${origin}/transcript-fetch/${key}`,
      chat_id: chatId,
      callback_url: `${origin}/transcript-callback/${key}`,
      callback_secret: callbackSecret,
    });
    if (!res.ok) throw new Error(`CCR trigger ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
  } catch (e) {
    console.error('Failed to fire CCR routine:', e);
    await send(env, `⚠️ Не смог запустить саммари-рутину: <code>${escapeHtml((e.message || String(e)).slice(0, 500))}</code>`, {}, chatId);
    return;
  }

  await send(env, '🧠 Отправил транскрипт в рутину Claude Code — саммари придёт сюда, как будет готово.', {}, chatId);
}

async function handleTranscriptFetch(env, key) {
  const text = await env.KV.get(`transcript:${key}`);
  if (text === null) return new Response('Not found or expired', { status: 404 });
  return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

async function handleTranscriptCallback(request, env, key) {
  const meta = await kget(env, `transcript-cb:${key}`, null);
  if (!meta) return new Response('Not found or expired', { status: 404 });

  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (token !== meta.secret) return new Response('Unauthorized', { status: 401 });

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }

  await send(env, body.summary || '⚠️ Рутина не вернула текст саммари.', {}, meta.chatId);
  await env.KV.delete(`transcript-cb:${key}`); // single use
  return new Response('OK');
}

// KV keys per meeting (all scoped by account label + meeting UUID):
//   zoom:done:…     — the "🎥 topic / link / password" message has been sent
//   zoom:txsent:…   — the transcript file has been delivered
//   zoom:pending:…  — still owed a transcript; the */5 cron keeps working it
//                     (see checkPendingZoomTranscripts) until it's delivered
//                     or the entry gives up.
// Keeping "link sent" and "transcript sent" apart is what lets a failed
// download be retried later without re-sending the link.
const ZOOM_KV_TTL = 60 * 60 * 72;

function zoomMeetingKey(account, meetingUuid) {
  return `${account.label}:${meetingUuid}`;
}

async function queueZoomPending(env, account, meetingUuid, fields) {
  const key = `zoom:pending:${zoomMeetingKey(account, meetingUuid)}`;
  const prev = await kget(env, key, null);
  await kset(env, key, {
    accountLabel: account.label,
    meetingUuid,
    firstSeenAt: Date.now(),
    attempts: 0,
    ...(prev || {}),
    ...fields,
  }, { expirationTtl: ZOOM_KV_TTL });
}

function findZoomTranscriptFile(recordingFiles) {
  return (recordingFiles || []).find(f =>
    f.file_type === 'TRANSCRIPT' || f.recording_type === 'audio_transcript' || f.file_extension === 'VTT'
  );
}

// Sends the link message (once) and tries to deliver the transcript file
// (once per call). Returns { sent: true } or { sent: false, error }. On any
// failure the meeting stays queued in zoom:pending for the cron to retry —
// it's queued *before* the download starts, so even the Worker being killed
// mid-download can't lose it.
async function handleZoomTranscriptCompleted(env, account, obj, downloadToken) {
  const meetingUuid = obj.uuid;
  const mk = zoomMeetingKey(account, meetingUuid);
  if (await env.KV.get(`zoom:txsent:${mk}`)) {
    await env.KV.delete(`zoom:pending:${mk}`);
    return { sent: true };
  }

  const chatId = account.chat_id || env.OWNER_CHAT_ID;
  const topic = obj.topic || 'Zoom-встреча';
  const startTime = obj.start_time ? new Date(obj.start_time) : null;
  const transcriptFile = findZoomTranscriptFile(obj.recording_files);

  if (!(await env.KV.get(`zoom:done:${mk}`))) {
    await env.KV.put(`zoom:done:${mk}`, '1', { expirationTtl: ZOOM_KV_TTL });
    const dateLabel = startTime ? startTime.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) : '';
    const lines = [`🎥 <b>${escapeHtml(topic)}</b>`];
    if (dateLabel) lines.push(dateLabel);
    if (obj.share_url) lines.push(`Запись: ${obj.share_url}`);
    if (obj.password) lines.push(`Пароль: <code>${escapeHtml(obj.password)}</code>`);
    if (transcriptFile) lines.push('📄 Транскрипт — следующим сообщением.');
    await send(env, lines.join('\n'), { link_preview_options: { is_disabled: true }, disable_web_page_preview: true }, chatId);
  }

  if (!transcriptFile) {
    // Diagnostic detail instead of a bare "not available" — kept in the queue
    // entry and shown if the cron eventually gives up.
    const kinds = (obj.recording_files || []).map(f => f.file_type || f.recording_type || f.file_extension || '?').join(', ') || '(нет файлов)';
    await queueZoomPending(env, account, meetingUuid, { topic, lastError: `транскрипта нет среди файлов записи: ${kinds}` });
    return { sent: false, error: 'no transcript file yet' };
  }

  await queueZoomPending(env, account, meetingUuid, {
    topic,
    ...(downloadToken ? { downloadToken } : {}),
    lastAttemptAt: Date.now(),
  });

  try {
    const vtt = await downloadZoomTranscript(env, account, transcriptFile.download_url, downloadToken);
    const text = vttToText(vtt);
    const speakers = extractSpeakers(text);
    const safeTopic = topic.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) || 'meeting';
    const dateStamp = startTime ? startTime.toISOString().slice(0, 10) : todayMSK();
    const caption = (`📄 Транскрипт: ${topic}` + (speakers.length ? `\n👥 Участники: ${speakers.join(', ')}` : '')).slice(0, 1000);
    const res = await sendDocument(env, `${safeTopic}_${dateStamp}.txt`, text || '(пустой транскрипт)', { caption }, chatId);
    if (!res?.ok) throw new Error(`Telegram sendDocument: ${res?.description || 'unknown error'}`);
    await env.KV.put(`zoom:txsent:${mk}`, '1', { expirationTtl: ZOOM_KV_TTL });
    await env.KV.delete(`zoom:pending:${mk}`);
    return { sent: true };
  } catch (e) {
    const error = (e.message || String(e)).slice(0, 1500);
    console.error(`Zoom transcript delivery failed (${mk}):`, error);
    const prev = await kget(env, `zoom:pending:${mk}`, null);
    await queueZoomPending(env, account, meetingUuid, { lastError: error, attempts: (prev?.attempts || 0) + 1 });
    return { sent: false, error };
  }
}

// The */5 cron works every queued meeting: re-reads its recording from the
// Recordings API (fresh download_url, and the transcript may simply not have
// existed yet — Zoom's transcription regularly takes 20-60+ minutes after the
// meeting, and recording.transcript_completed itself doesn't always fire) and
// retries delivery. Gives up — with the actual reason — after
// ZOOM_PENDING_GIVE_UP_MINUTES of no transcript, or ZOOM_MAX_DOWNLOAD_ATTEMPTS
// failed downloads of one that does exist.
const ZOOM_PENDING_GIVE_UP_MINUTES = 240;
const ZOOM_MAX_DOWNLOAD_ATTEMPTS = 8;

async function checkPendingZoomTranscripts(env, { force = false } = {}) {
  const list = await env.KV.list({ prefix: 'zoom:pending:' });
  const accounts = getZoomAccounts(env);
  const report = [];

  for (const key of list.keys) {
    const pending = await kget(env, key.name, null);
    const account = pending && accounts.find(a => a.label === pending.accountLabel);
    if (!pending || !account) {
      await env.KV.delete(key.name);
      continue;
    }
    const mk = zoomMeetingKey(account, pending.meetingUuid);
    if (await env.KV.get(`zoom:txsent:${mk}`)) {
      await env.KV.delete(key.name);
      continue;
    }
    // The webhook path is probably mid-download right now — don't race it.
    if (!force && pending.lastAttemptAt && Date.now() - pending.lastAttemptAt < 120000) continue;

    let result = null;
    try {
      const token = await getZoomAccessToken(env, account);
      // Zoom's API wants a UUID that starts with / or contains // double-encoded.
      const uuidPath = encodeURIComponent(encodeURIComponent(pending.meetingUuid));
      const res = await fetch(`https://api.zoom.us/v2/meetings/${uuidPath}/recordings`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (findZoomTranscriptFile(data.recording_files)) {
          result = await handleZoomTranscriptCompleted(env, account, data, pending.downloadToken || null);
        } else {
          result = { sent: false, error: 'no transcript file yet' };
        }
      } else {
        const error = `Zoom API GET /meetings/…/recordings ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`;
        if (res.status !== 404) console.error(`${error} (${mk})`);
        await queueZoomPending(env, account, pending.meetingUuid, { lastError: error });
        result = { sent: false, error };
      }
    } catch (e) {
      const error = (e.message || String(e)).slice(0, 1500);
      console.error(`Zoom pending-transcript poll failed (${mk}):`, error);
      await queueZoomPending(env, account, pending.meetingUuid, { lastError: error });
      result = { sent: false, error };
    }
    report.push({ meetingUuid: pending.meetingUuid, topic: pending.topic, ...result });
    if (result.sent) continue;

    const latest = (await kget(env, key.name, null)) || pending;
    const timedOut = Date.now() - latest.firstSeenAt >= ZOOM_PENDING_GIVE_UP_MINUTES * 60000;
    const tooManyFailures = (latest.attempts || 0) >= ZOOM_MAX_DOWNLOAD_ATTEMPTS;
    if (timedOut || tooManyFailures) {
      const chatId = account.chat_id || env.OWNER_CHAT_ID;
      const why = latest.lastError ? `\nПричина: <code>${escapeHtml(latest.lastError.slice(0, 700))}</code>` : '';
      await send(env, `⚠️ Не получилось прислать транскрипт встречи «${escapeHtml(latest.topic || 'Zoom-встреча')}». Ссылка на запись — в более раннем сообщении.${why}`, {}, chatId);
      await env.KV.delete(key.name);
    }
  }
  return report;
}

// Every cloud recording of the account since `from` (YYYY-MM-DD). Tries
// /users/me first (resolves to the S2S app's owner and needs only the
// recording-list scope), then walking all users (needs user:read:list_users:admin
// too, which S2S apps often don't have).
async function listZoomRecordings(env, account, from) {
  const token = await getZoomAccessToken(env, account);
  const get = async path => {
    const res = await fetch(`https://api.zoom.us/v2${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Zoom API GET ${path.split('?')[0]} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
    return res.json();
  };
  try {
    return (await get(`/users/me/recordings?from=${from}&page_size=300`)).meetings || [];
  } catch (meError) {
    try {
      const usersData = await get('/users?status=active&page_size=300');
      const meetings = [];
      for (const user of usersData.users || []) {
        const data = await get(`/users/${encodeURIComponent(user.id)}/recordings?from=${from}&page_size=300`);
        meetings.push(...(data.meetings || []));
      }
      return meetings;
    } catch (usersError) {
      throw new Error(`${meError.message} | ${usersError.message}`);
    }
  }
}

async function handleZoomWebhook(request, env, label, ctx) {
  const account = getZoomAccounts(env).find(a => a.label === label);
  if (!account) return new Response('Unknown account', { status: 404 });

  const bodyText = await request.text();
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }

  // Zoom's one-time endpoint validation handshake — no signature to check yet.
  if (body.event === 'endpoint.url_validation') {
    const plainToken = body.payload?.plainToken;
    if (!plainToken) return new Response('Missing plainToken', { status: 400 });
    return jsonResponse({ plainToken, encryptedToken: await hmacHex(account.webhook_secret_token, plainToken) });
  }

  const signature = request.headers.get('x-zm-signature') || '';
  const timestamp = request.headers.get('x-zm-request-timestamp') || '';
  const expected = `v0=${await hmacHex(account.webhook_secret_token, `v0:${timestamp}:${bodyText}`)}`;
  if (signature !== expected) return new Response('Invalid signature', { status: 401 });

  const obj = body.payload?.object;
  if (body.event === 'recording.completed' && obj) {
    console.log(`Zoom recording.completed (${account.label}): ${obj.uuid}`);
    // recording.transcript_completed is the one that normally sends to Telegram, but
    // it doesn't always fire (a known Zoom gap). Queue this meeting for the every-5-minute
    // cron (checkPendingZoomTranscripts) to poll for a transcript as a fallback. Harmless
    // if the webhook does show up — the zoom:done / zoom:txsent keys keep both paths from
    // sending the link or the file twice.
    await queueZoomPending(env, account, obj.uuid, { topic: obj.topic || 'Zoom-встреча' });
  } else if (body.event === 'recording.transcript_completed' && obj) {
    // Downloading can take several seconds, past what Zoom waits for a webhook
    // response before treating it as failed and retrying delivery. Ack Zoom
    // immediately and do the work in the background via waitUntil (bounded to
    // ~30s by Cloudflare — see downloadZoomTranscript; anything that doesn't
    // finish in time is still queued for the cron to retry).
    const work = handleZoomTranscriptCompleted(env, account, obj, body.payload?.download_token);
    if (ctx?.waitUntil) ctx.waitUntil(work);
    else await work; // no execution context (e.g. local test) — fall back to awaiting inline
  }

  return new Response('OK');
}

// ── Entry point ───────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/github/webhook' || url.pathname === '/github/webhook/') {
      try {
        return await handleGithubWebhook(request, env);
      } catch (e) {
        console.error('GitHub webhook error:', e);
        return jsonResponse({ ok: false, error: e.message || String(e) }, 500);
      }
    }

    if (url.pathname.startsWith('/grok/')) {
      try {
        return await handleGrokApi(request, env, url);
      } catch (e) {
        console.error('Grok bridge error:', e);
        return jsonResponse({ ok: false, error: e.message || String(e) }, 500);
      }
    }

    if (url.pathname.startsWith('/zoom/webhook/')) {
      try {
        return await handleZoomWebhook(request, env, url.pathname.slice('/zoom/webhook/'.length), ctx);
      } catch (e) {
        console.error('Zoom webhook error:', e);
        return new Response('Error: ' + e.message, { status: 500 });
      }
    }

    // CORS: the agency sales CRM (cantor-agency-web /sales-crm, another origin)
    // reads chats and sends replies through this same API with the same
    // INBOX_ACCESS_TOKEN bearer — auth is the token, never a cookie, so a
    // wildcard origin exposes nothing extra.
    if (url.pathname.startsWith('/message/api/sales-crm/')) {
      return crmPrivateBridge(request, env, url.pathname.split('/').pop());
    }
    if (url.pathname.startsWith('/message/api/')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: INBOX_CORS_HEADERS });
      let res;
      try {
        res = await handleInboxApi(request, env, url, ctx);
      } catch (e) {
        console.error('Inbox API error:', e);
        res = jsonResponse({ error: e.message }, 500);
      }
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(INBOX_CORS_HEADERS)) headers.set(k, v);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    if (url.pathname === '/inbox/webhook') {
      if (request.method !== 'POST') return new Response('OK');
      try {
        return await handleInboxWebhook(request, env, ctx);
      } catch (e) {
        console.error('Inbox webhook error:', e);
        return new Response('Error: ' + e.message, { status: 500 });
      }
    }

    // One-time setup helper: registers the inbox bot's webhook with Telegram
    // (pointing at /inbox/webhook, with INBOX_TG_WEBHOOK_SECRET if set).
    // Secured with the main bot token as a shared secret, like the other
    // /debug/* endpoints below.
    if (url.pathname === '/debug/inbox-setwebhook') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      if (!env.INBOX_TG_TOKEN) return jsonResponse({ ok: false, error: 'INBOX_TG_TOKEN secret not set' });
      try {
        const params = { url: `${url.origin}/inbox/webhook`, allowed_updates: ['message', 'edited_message', 'business_connection', 'business_message', 'edited_business_message', 'deleted_business_messages'] };
        if (env.INBOX_TG_WEBHOOK_SECRET) params.secret_token = env.INBOX_TG_WEBHOOK_SECRET;
        const res = await inboxTgReq(env, 'setWebhook', params);
        return jsonResponse(res);
      } catch (e) {
        return jsonResponse({ ok: false, error: e.message || String(e) });
      }
    }

    // One-time pass over chats captured before the CRM sync existed: queues
    // every personal chat; the */5 cron then works through them a few at a
    // time (see crmProcessQueue).
    if (url.pathname === '/debug/crm-backfill') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      if (!crmEnabled(env)) return jsonResponse({ ok: false, error: 'CRM_SYNC_SECRET secret not set' });
      const candidates = (await inboxLoadConversations(env)).filter(crmIsCandidate);
      for (const c of candidates) {
        await kset(env, `crmsync:dirty:${c.chatId}`, { at: 0 }, { expirationTtl: 60 * 60 * 24 * 7 });
      }
      return jsonResponse({ ok: true, queued: candidates.length });
    }

    if (url.pathname === '/ara/api/progress') {
      try {
        return await handleAraProgress(request, env);
      } catch (e) {
        console.error('ARA progress error:', e);
        return jsonResponse({ error: e.message }, 500);
      }
    }

    if (url.pathname === '/mylife/api/manual-applications' || /^\/mylife\/api\/manual-applications\/[a-z0-9-]+\/(cv|letter)$/.test(url.pathname)) {
      return handleManualApplications(request, env, url.pathname);
    }

    if (url.pathname.startsWith('/mylife/api/')) {
      try {
        return await handleMylifeApi(request, env, url);
      } catch (e) {
        console.error('MyLife API error:', e);
        return jsonResponse({ error: e.message }, 500);
      }
    }

    if (url.pathname === '/deutsch/api/progress') {
      try {
        return await handleSyncedProgress(request, env, DEUTSCH_PROGRESS_KEY);
      } catch (e) {
        console.error('Deutsch progress error:', e);
        return jsonResponse({ error: e.message }, 500);
      }
    }

    if (url.pathname === '/deutsch/api/ai') {
      try {
        return await handleDeutschAi(request, env, ctx);
      } catch (e) {
        console.error('Deutsch AI error:', e);
        return jsonResponse({ error: e.message }, 500);
      }
    }

    if (url.pathname === '/mylife/mcp') {
      return handleMylifeMcp(request, env, url);
    }

    if (url.pathname === '/video/mcp') {
      return handleVideoMcp(request, env, url);
    }

    // Manual check that the Llama fallback (Cloudflare Workers AI) responds,
    // independent of Claude/CLAUDE_API — same model callClaudeStreaming falls
    // back to on Claude failure. No side effects (doesn't message Telegram or
    // touch stored data), so unlike /debug/morning it needs no token.
    if (url.pathname === '/debug/llama') {
      try {
        const result = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
          messages: [{ role: 'user', content: 'Ответь одним словом: работаешь?' }],
        });
        return jsonResponse({ ok: true, response: result?.response ?? null });
      } catch (e) {
        console.error('Llama debug check failed:', e);
        return jsonResponse({ ok: false, error: e.message || String(e) }, 500);
      }
    }

    // Manual check of ZOOM_ACCOUNTS_JSON — reports parsed account labels
    // (never secrets) so a "/zoom/webhook/<label> -> Unknown account" report
    // can be diagnosed (missing/invalid secret vs. a label typo/mismatch).
    if (url.pathname === '/debug/zoom-accounts') {
      const { accounts, error } = parseZoomAccounts(env);
      return jsonResponse({
        error,
        count: accounts.length,
        accounts: accounts.map(a => ({
          label: a.label ?? null,
          hasAccountId: !!a.account_id,
          hasClientId: !!a.client_id,
          hasClientSecret: !!a.client_secret,
          hasWebhookSecretToken: !!a.webhook_secret_token,
          chatId: a.chat_id ?? null,
        })),
      });
    }

    // Manually run the every-5-minute Zoom transcript poll right now (instead of
    // waiting for the cron) and report, per queued meeting, whether the
    // transcript went out and if not, why. Same effects as the real cron.
    if (url.pathname === '/debug/zoom-poll') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      try {
        const report = await checkPendingZoomTranscripts(env, { force: true });
        const list = await env.KV.list({ prefix: 'zoom:pending:' });
        const pending = [];
        for (const k of list.keys) {
          const p = await kget(env, k.name, null);
          if (p) pending.push({ ...p, downloadToken: p.downloadToken ? '(set)' : undefined });
        }
        return jsonResponse({ ok: true, report, pending });
      } catch (e) {
        console.error('Zoom poll debug check failed:', e);
        return jsonResponse({ ok: false, error: e.message || String(e) }, 500);
      }
    }

    // Re-send transcripts that never arrived: lists every account's cloud
    // recordings since ?from=YYYY-MM-DD (default: today), queues each one
    // whose transcript file hasn't been delivered yet, and runs the poll. The
    // link message isn't repeated for meetings that already got one.
    if (url.pathname === '/debug/zoom-resend') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      const from = url.searchParams.get('from') || new Date().toISOString().slice(0, 10);
      const queued = [];
      const errors = [];
      // ?uuids=a,b,… (meeting UUIDs, e.g. from Zoom's web portal) queues those
      // meetings directly — no recording-list API access needed, just the same
      // per-meeting lookup the cron does. Goes to the first configured account
      // unless ?label= names another.
      const uuids = (url.searchParams.get('uuids') || '').split(',').map(u => u.trim()).filter(Boolean);
      if (uuids.length) {
        const accounts = getZoomAccounts(env);
        const account = accounts.find(a => a.label === url.searchParams.get('label')) || accounts[0];
        if (!account) return jsonResponse({ ok: false, error: 'no Zoom accounts configured' });
        for (const uuid of uuids) {
          if (await env.KV.get(`zoom:txsent:${zoomMeetingKey(account, uuid)}`)) continue;
          await queueZoomPending(env, account, uuid, { topic: 'Zoom-встреча' });
          queued.push({ account: account.label, meetingUuid: uuid });
        }
      }
      for (const account of uuids.length ? [] : getZoomAccounts(env)) {
        try {
          for (const m of await listZoomRecordings(env, account, from)) {
            if (!findZoomTranscriptFile(m.recording_files)) continue;
            if (await env.KV.get(`zoom:txsent:${zoomMeetingKey(account, m.uuid)}`)) continue;
            await queueZoomPending(env, account, m.uuid, { topic: m.topic || 'Zoom-встреча' });
            queued.push({ account: account.label, meetingUuid: m.uuid, topic: m.topic, start_time: m.start_time });
          }
        } catch (e) {
          errors.push({ account: account.label, error: e.message || String(e) });
        }
      }
      const report = await checkPendingZoomTranscripts(env, { force: true });
      return jsonResponse({ ok: true, from, queued, errors, report });
    }

    // Manual trigger for debugging scheduled jobs (secured with bot token as secret)
    if (url.pathname === '/threads/status') return threadsPublicStatus(env);

    // Instagram: открытая статистика, приём токена от GitHub Actions и отладка
    if (url.pathname === '/instagram/status') return instagramPublicStatus(env, url);
    if (url.pathname === '/instagram/token' && request.method === 'POST') {
      const r = await instagramAcceptToken(env, send, request);
      return jsonResponse(r.body, r.status);
    }
    // YouTube: открытая статистика, приём ключей от GitHub Actions и отладка
    if (url.pathname === '/youtube/status') return youtubePublicStatus(env, url);
    if (url.pathname === '/youtube/token' && request.method === 'POST') {
      const r = await youtubeAcceptToken(env, send, request);
      return jsonResponse(r.body, r.status);
    }
    if (url.pathname === '/debug/youtube') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      try { return jsonResponse(await youtubeDebug(env, send, url)); }
      catch (e) { return jsonResponse({ ok: false, error: e.message || String(e) }, 500); }
    }
    // TikTok: ключи от GitHub Actions, вход владельца, открытая статистика и отладка
    if (url.pathname === '/tiktok/status') return tiktokPublicStatus(env, url);
    if (url.pathname === '/tiktok/connect') return tiktokConnect(env, url);
    if (url.pathname === '/tiktok/callback' || url.pathname === '/tiktok/callback/') return tiktokCallback(env, send, url);
    if (url.pathname === '/tiktok/keys' && request.method === 'POST') {
      const r = await tiktokAcceptKeys(env, request);
      return jsonResponse(r.body, r.status);
    }
    if (url.pathname === '/debug/tiktok') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      try { return jsonResponse(await tiktokDebug(env, send, url)); }
      catch (e) { return jsonResponse({ ok: false, error: e.message || String(e) }, 500); }
    }
    if (url.pathname === '/debug/instagram') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      try { return jsonResponse(await instagramDebug(env, send, url)); }
      catch (e) { return jsonResponse({ ok: false, error: e.message || String(e) }, 500); }
    }

    if (url.pathname === '/threads/token' && request.method === 'POST') {
      const r = await threadsAcceptToken(env, send, request);
      return jsonResponse(r.body, r.status);
    }

    // Threads: /debug/threads — статусы очереди, ?run=1 — выполнить тик сейчас, ?report=1 — прислать отчёт
    if (url.pathname === '/debug/threads') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      try {
        if (url.searchParams.get('report') === '1') {
          await send(env, await threadsReportText(env), { disable_web_page_preview: true });
          return new Response('Report sent');
        }
        const tick = url.searchParams.get('run') === '1' ? await threadsTick(env, send) : null;
        return jsonResponse({ tick, posts: await threadsStatus(env) });
      } catch (e) {
        return jsonResponse({ ok: false, error: e.message || String(e) }, 500);
      }
    }

    if (url.pathname === '/debug/morning') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      try {
        await send(env, await lifeMorningBriefText(env));
        await lifeSendCheckinPrompts(env, 'morning');
        return new Response('Sent');
      } catch (e) {
        console.error('Manual trigger failed:', e);
        return new Response('Error: ' + e.message, { status: 500 });
      }
    }

    // Manual check that CCR_TRIGGER_URL/CCR_TRIGGER_TOKEN actually reach the
    // Routine's "Call via API" trigger — reports the raw status/body instead
    // of guessing, since a bad URL/token/payload shape all fail differently.
    if (url.pathname === '/debug/ccr-trigger') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      if (!env.CCR_TRIGGER_URL || !env.CCR_TRIGGER_TOKEN) {
        return jsonResponse({ ok: false, error: 'CCR_TRIGGER_URL or CCR_TRIGGER_TOKEN secret not set' });
      }
      try {
        const res = await fireCcrRoutine(env, {
          transcript_url: `${url.origin}/transcript-fetch/debug-test`,
          chat_id: 'debug-test',
          callback_url: `${url.origin}/transcript-callback/debug-test`,
          callback_secret: 'debug-test',
        });
        const bodyText = await res.text().catch(() => '');
        return jsonResponse({ ok: res.ok, status: res.status, body: bodyText.slice(0, 2000) });
      } catch (e) {
        return jsonResponse({ ok: false, error: e.message || String(e) });
      }
    }

    if (url.pathname.startsWith('/transcript-fetch/')) {
      return handleTranscriptFetch(env, url.pathname.slice('/transcript-fetch/'.length));
    }

    if (url.pathname.startsWith('/transcript-callback/')) {
      return handleTranscriptCallback(request, env, url.pathname.slice('/transcript-callback/'.length));
    }

    if (url.pathname.startsWith('/reels/')) {
      try {
        return await handleReelsApi(request, env, url.pathname.slice('/reels/'.length));
      } catch (e) {
        console.error('Reels API error:', e);
        return jsonResponse({ ok: false, error: e.message || String(e) }, 500);
      }
    }

    // Manual check that REELS_TRIGGER_URL/REELS_TRIGGER_TOKEN reach the reels Routine
    if (url.pathname === '/debug/reels-trigger') {
      if (url.searchParams.get('token') !== env.TG_TOKEN) return new Response('Forbidden', { status: 403 });
      return jsonResponse(await fireReelsRoutine(env, { event: 'ping', reel_id: 'debug', text: 'проверка связи из воркера' }));
    }

    if (request.method !== 'POST') return new Response('OK');

    if (url.pathname !== '/webhook' && url.pathname !== '/') {
      return new Response('Not found', { status: 404 });
    }

    try {
      const body = await request.json();
      if (body.message) {
        await handleMessage(env, body.message, url.origin);
      } else if (body.callback_query) {
        await handleCallback(env, body.callback_query);
      }
    } catch (e) {
      console.error('Worker error:', e);
    }

    return new Response('OK');
  },

  async scheduled(event, env) {
    try {
      await handleScheduled(env, event.cron, event.scheduledTime);
    } catch (e) {
      console.error('Scheduled job failed:', e);
      try {
        await send(env, `⚠️ <b>Сбой в плановой задаче</b> (cron: ${event.cron})\n<code>${(e.message || String(e)).slice(0, 300)}</code>`);
      } catch {}
    }
  },
};
