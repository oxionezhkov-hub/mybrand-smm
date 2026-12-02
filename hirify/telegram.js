// The producer writes through Cloudflare's authenticated KV API. The Worker
// uses the private owner chat already configured for MyLife.
const OUTBOX = 'hirify:outbox:';
const STATUS = 'hirify:status:';
const RETENTION = 90 * 86400;
const MAX_ATTEMPTS = 5;
const MAX_PDF_BASE64 = 2 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const HH_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?hh\.ru$/;
const SLUGGED_JOB = /^\/jobs\/[0-9]+-[a-z0-9-]+$/;
const GREENHOUSE_JOB = /^\/[a-z0-9_-]+\/jobs\/[0-9]+\/?$/i;
const UUID_JOB = '/[a-z0-9][a-z0-9._-]*/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const LEVER_JOB = new RegExp(`^${UUID_JOB}(?:/apply)?/?$`, 'i');
const JOB_PATHS = new Map([
  ['hirify.me', SLUGGED_JOB],
  ['wellfound.com', SLUGGED_JOB],
  ['career.habr.com', /^\/vacancies\/[0-9]+\/?$/],
  ['getmatch.ru', /^\/vacancies\/[0-9]+-[a-z0-9-]+\/?$/],
  ['boards.greenhouse.io', GREENHOUSE_JOB],
  ['job-boards.greenhouse.io', GREENHOUSE_JOB],
  ['job-boards.eu.greenhouse.io', GREENHOUSE_JOB],
  ['jobs.ashbyhq.com', new RegExp(`^${UUID_JOB}(?:/application)?/?$`, 'i')],
  ['jobs.lever.co', LEVER_JOB],
  ['jobs.eu.lever.co', LEVER_JOB],
  ['jobs.smartrecruiters.com', /^\/[a-z0-9_-]+\/[0-9]+(?:-[a-z0-9-]+)?\/?$/i],
  ['apply.workable.com', /^\/(?:[a-z0-9_-]+\/)?j\/[a-z0-9]+(?:\/apply)?\/?$/i],
]);

const STAGES = {
  s: ['Отправил', 'applied'],
  r: ['Есть ответ', 'replied'],
  i: ['Позвали на интервью', 'interview'],
  o: ['Получил оффер', 'offer'],
  x: ['Закрыть', 'closed'],
};

function keyboard(id, token, link, stage) {
  const button = code => {
    const [label, value] = STAGES[code];
    return {
      text: stage === value ? `✓ ${label}` : label,
      callback_data: `hj:${id}:${token}:${code}`,
    };
  };
  return {
    inline_keyboard: [
      [{ text: 'Открыть вакансию', url: link }],
      [button('s'), button('r')],
      [button('i'), button('o'), button('x')],
    ],
  };
}

function vacancyLink(link) {
  if (typeof link !== 'string') return false;

  let url;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  // Only accept canonical links to individual postings, with no tracking or redirect parameters.
  if (url.protocol !== 'https:' || url.port || link !== `${url.origin}${url.pathname}`) return false;
  if (HH_HOST.test(url.hostname)) return /^\/vacancy\/[0-9]+\/?$/.test(url.pathname);
  return JOB_PATHS.get(url.hostname)?.test(url.pathname) ?? false;
}

function parseCard(card) {
  if (!card || typeof card.title !== 'string' || !card.title.trim() ||
      typeof card.text !== 'string' || !card.text.trim() || !vacancyLink(card.link)) {
    return null;
  }
  const text = `${card.title.trim()}\n\n${card.text.trim()}`;
  if (text.length > (card.pdf ? 1024 : 4096)) return null;

  const stages = Object.values(STAGES).map(([, stage]) => stage);
  const stage = card.stage ?? 'prepared';
  if (stage !== 'prepared' && !stages.includes(stage)) return null;
  if (!card.pdf) return { text, link: card.link, stage };

  const { filename, base64 } = card.pdf;
  if (typeof filename !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.pdf$/.test(filename) ||
      typeof base64 !== 'string' || base64.length > MAX_PDF_BASE64 ||
      !base64.startsWith('JVBERi0')) return null;

  try {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    return { text, link: card.link, stage, pdf: { filename, bytes } };
  } catch {
    return null;
  }
}

async function telegram(env, method, params, fetcher) {
  const body = params instanceof FormData ? params : JSON.stringify(params);
  const headers = params instanceof FormData ? undefined : { 'Content-Type': 'application/json' };
  const response = await fetcher(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: 'POST', headers, body,
  });
  return response.json();
}

async function sendCard(env, id, card, token, fetcher) {
  const chatId = String(env.OWNER_CHAT_ID);
  const markup = keyboard(id, token, card.link, card.stage);
  if (!card.pdf) {
    return telegram(env, 'sendMessage', {
      chat_id: chatId, text: card.text, reply_markup: markup, disable_web_page_preview: true,
    }, fetcher);
  }
  const form = new FormData();
  form.append('chat_id', chatId);
  form.append('caption', card.text);
  form.append('reply_markup', JSON.stringify(markup));
  form.append('document', new Blob([card.pdf.bytes], { type: 'application/pdf' }), card.pdf.filename);
  return telegram(env, 'sendDocument', form, fetcher);
}

async function saveStatus(env, id, state) {
  await env.KV.put(STATUS + id, JSON.stringify(state), { expirationTtl: RETENTION });
}

async function deliverOutboxItem(env, key, fetcher) {
  const id = key.slice(OUTBOX.length);
  if (!ID.test(id)) {
    await env.KV.delete(key);
    return;
  }
  const previous = await env.KV.get(STATUS + id, 'json');
  if (previous?.delivery === 'delivered' || previous?.delivery === 'failed') {
    await env.KV.delete(key);
    return;
  }

  const raw = await env.KV.get(key);
  if (raw === null) return;
  let card;
  try {
    card = parseCard(JSON.parse(raw));
  } catch {
    // An invalid outbox entry must not block other messages.
  }
  if (!card) {
    await saveStatus(env, id, { delivery: 'failed', reason: 'invalid_card' });
    await env.KV.delete(key);
    return;
  }

  const token = crypto.randomUUID().replaceAll('-', '');
  const attempts = (previous?.attempts ?? 0) + 1;
  let response;
  try {
    response = await sendCard(env, id, card, token, fetcher);
  } catch {
    // Fetch errors can include the Telegram URL, which contains the bot token.
  }
  if (!response?.ok || !Number.isSafeInteger(response.result?.message_id)) {
    const delivery = attempts < MAX_ATTEMPTS ? 'retrying' : 'failed';
    await saveStatus(env, id, { delivery, attempts, reason: 'telegram_error' });
    if (delivery === 'failed') await env.KV.delete(key);
    return;
  }

  const now = new Date().toISOString();
  await saveStatus(env, id, {
    delivery: 'delivered', attempts, token, message_id: response.result.message_id,
    link: card.link, stage: card.stage, delivered_at: now, updated_at: now,
  });
  await env.KV.delete(key);
}

export async function deliverHirifyCards(env, fetcher = fetch) {
  if (!env.KV || !env.TG_TOKEN || !env.OWNER_CHAT_ID) return;
  const { keys } = await env.KV.list({ prefix: OUTBOX, limit: 5 });
  for (const { name } of keys) {
    try {
      await deliverOutboxItem(env, name, fetcher);
    } catch {
      console.error('MyLife could not process a Hirify outbox item');
    }
  }
}

export async function handleHirifyCallback(env, query, fetcher = fetch) {
  const owner = String(env.OWNER_CHAT_ID ?? '');
  if (!owner || String(query.from?.id) !== owner ||
      String(query.message?.chat?.id) !== owner || query.message?.chat?.type !== 'private') return;

  const match = /^hj:([a-z0-9][a-z0-9-]{0,23}):([a-f0-9]{32}):([sriox])$/.exec(query.data);
  if (!match) return;
  const [, id, token, code] = match;
  const state = await env.KV.get(STATUS + id, 'json');
  if (state?.delivery !== 'delivered' || state.token !== token ||
      state.message_id !== query.message.message_id) return;

  const [label, stage] = STAGES[code];
  if (state.stage !== stage) {
    await saveStatus(env, id, { ...state, stage, updated_at: new Date().toISOString() });
  }
  await Promise.allSettled([
    telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text: label }, fetcher),
    telegram(env, 'editMessageReplyMarkup', {
      chat_id: owner, message_id: state.message_id, reply_markup: keyboard(id, token, state.link, stage),
    }, fetcher),
  ]);
}
