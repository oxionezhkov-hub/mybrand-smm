import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverHirifyCards, handleHirifyCallback } from './telegram.js';

const ID = '1386115-20261202';
const OUTBOX = `hirify:outbox:${ID}`;
const STATUS = `hirify:status:${ID}`;
const card = {
  title: 'vsevpn · Head of Growth',
  text: 'Отклик отправлен. Следующая проверка — 9 декабря.',
  link: 'https://hirify.me/jobs/1386115-rukovoditel-marketinga-vpn',
  stage: 'applied',
  pdf: { filename: 'resume.pdf', base64: btoa('%PDF-1.7\n') },
};

function fixture(value = card) {
  const data = new Map([[OUTBOX, JSON.stringify(value)]]);
  const calls = [];
  const env = {
    OWNER_CHAT_ID: '99',
    TG_TOKEN: 'test',
    KV: {
      async list({ prefix, limit }) {
        return { keys: [...data.keys()].filter(key => key.startsWith(prefix)).slice(0, limit)
          .map(name => ({ name })) };
      },
      async get(key, type) {
        const value = data.get(key) ?? null;
        return type === 'json' ? JSON.parse(value) : value;
      },
      async put(key, value) { data.set(key, value); },
      async delete(key) { data.delete(key); },
    },
  };
  const fetcher = async (url, { body }) => {
    calls.push({ method: new URL(url).pathname.split('/').pop(), body });
    return Response.json({ ok: true, result: { message_id: 17 } });
  };
  return { data, env, calls, fetcher };
}

test('PDF and progress buttons reach only the configured owner, once per card', async () => {
  const { data, env, calls, fetcher } = fixture({ ...card, chat_id: '100' });
  await deliverHirifyCards(env, fetcher);
  assert.equal(calls[0].method, 'sendDocument');
  const form = calls[0].body;
  assert.equal(form.get('chat_id'), '99');
  assert.equal(form.get('document').type, 'application/pdf');
  assert.equal(form.get('document').name, 'resume.pdf');
  const markup = JSON.parse(form.get('reply_markup'));
  assert.equal(markup.inline_keyboard[1][0].text, '✓ Отправил');
  const button = markup.inline_keyboard[2][0].callback_data;
  assert.ok(button.length <= 64);
  assert.equal(data.has(OUTBOX), false);

  data.set(OUTBOX, JSON.stringify(card));
  await deliverHirifyCards(env, fetcher);
  assert.equal(calls.length, 1);
  const query = {
    from: { id: 99 }, id: 'button', data: button,
    message: { message_id: 17, chat: { id: 99, type: 'private' } },
  };
  await handleHirifyCallback(env, { ...query, from: { id: 100 } }, fetcher);
  await handleHirifyCallback(env, { ...query, data: button.replace(/:[a-f0-9]{32}:/, `:${'0'.repeat(32)}:`) }, fetcher);
  assert.equal(JSON.parse(data.get(STATUS)).stage, 'applied');
  assert.equal(calls.length, 1);
  await handleHirifyCallback(env, query, fetcher);
  assert.equal(JSON.parse(data.get(STATUS)).stage, 'interview');
  assert.deepEqual(calls.slice(1).map(call => call.method), ['answerCallbackQuery', 'editMessageReplyMarkup']);
});

test('Telegram failures are retried up to five times', async () => {
  const { data, env } = fixture({ ...card, pdf: undefined });
  let attempts = 0;
  const fail = async () => {
    attempts++;
    return Response.json({ ok: false });
  };
  await deliverHirifyCards(env, fail);
  assert.equal(JSON.parse(data.get(STATUS)).delivery, 'retrying');
  assert.equal(data.has(OUTBOX), true);
  for (let i = 0; i < 5; i++) await deliverHirifyCards(env, fail);
  assert.equal(attempts, 5);
  assert.equal(data.has(OUTBOX), false);
  assert.equal(JSON.parse(data.get(STATUS)).delivery, 'failed');
});

test('invalid cards are rejected before reaching Telegram', async () => {
  const { data, env, calls, fetcher } = fixture({ ...card, link: 'https://example.com' });
  await deliverHirifyCards(env, fetcher);
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(data.get(STATUS)).reason, 'invalid_card');
  assert.equal(data.has(OUTBOX), false);
});

test('external posting links are delivered in the card button and preserved for progress updates', async () => {
  const links = [
    'https://hh.ru/vacancy/139902236',
    'https://spb.hh.ru/vacancy/139902236',
    'https://career.habr.com/vacancies/1000170559',
    'https://getmatch.ru/vacancies/37160-chief-marketing-officer-cmo',
    'https://wellfound.com/jobs/4943298-head-of-growth',
    'https://job-boards.greenhouse.io/company/jobs/1234567',
    'https://job-boards.eu.greenhouse.io/company/jobs/1234567',
    'https://boards.greenhouse.io/company/jobs/1234567',
    'https://jobs.ashbyhq.com/sauna.ai/56f92234-3ad1-4eaf-8f95-c53fa15af0a0',
    'https://jobs.lever.co/company/2532fc73-7b38-46f1-ad4d-289543999832/apply',
    'https://jobs.eu.lever.co/numan/2532fc73-7b38-46f1-ad4d-289543999832',
    'https://jobs.smartrecruiters.com/AccorHotel/744000162334380-director-marketing-partnerships',
    'https://apply.workable.com/j/27254F1D50/apply/',
  ];
  for (const link of links) {
    const { data, env, calls, fetcher } = fixture({ ...card, link, pdf: undefined });
    await deliverHirifyCards(env, fetcher);
    assert.equal(calls[0]?.method, 'sendMessage', link);
    const { inline_keyboard: keyboard } = JSON.parse(calls[0].body).reply_markup;
    assert.equal(keyboard[0][0].url, link);
    assert.equal(JSON.parse(data.get(STATUS)).link, link);
  }
});

test('noncanonical URLs and pages other than individual postings cannot reach Telegram', async () => {
  const links = [
    'http://hh.ru/vacancy/139902236',
    'https://localhost/vacancy/139902236',
    'https://127.0.0.1/vacancy/139902236',
    'https://example.com/jobs/4943298-head-of-growth',
    'https://hh.ru.example.com/vacancy/139902236',
    'https://example.com@hh.ru/vacancy/139902236',
    'https://hh.ru:443/vacancy/139902236',
    'https://hh.ru:8443/vacancy/139902236',
    'https://hh.ru/search/../vacancy/139902236',
    'https://hh.ru/vacancy/139902236?redirect=https://example.com',
    'https://hh.ru/vacancy/139902236#section',
    'https://hh.ru/vacancy/139902236\n',
    'https://career.habr.com/vacancies/spec/marketing',
    'https://job-boards.greenhouse.io/company',
    'https://jobs.lever.co/company/not-a-posting',
  ];
  for (const link of links) {
    const { data, env, calls, fetcher } = fixture({ ...card, link });
    await deliverHirifyCards(env, fetcher);
    assert.equal(calls.length, 0, link);
    assert.equal(JSON.parse(data.get(STATUS)).reason, 'invalid_card', link);
  }
});
