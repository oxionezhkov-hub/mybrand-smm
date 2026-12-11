const api = '/mylife/api/manual-applications';
const statusKey = 'manual-queue-v1';
const byId = id => document.getElementById(id);
let token = localStorage.getItem('inbox_token') || '';
let jobs = [];
let sent;
try {
  sent = JSON.parse(localStorage.getItem(statusKey)) || {};
} catch {
  sent = {};
}

function request(path = '') {
  return fetch(api + path, { headers: { Authorization: 'Bearer ' + token } });
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function jobRow(job) {
  const item = element('li', '');
  const row = element('div', '', 'row');
  const title = element('div', '');
  title.append(element('div', job.company, 'meta'), element('h2', job.role), element('div', job.location, 'meta'));
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = Boolean(sent[job.id]);
  check.setAttribute('aria-label', job.company + ' — отправлено');
  check.addEventListener('change', () => {
    sent[job.id] = check.checked;
    localStorage.setItem(statusKey, JSON.stringify(sent));
    if (byId('filter').value !== 'all') render();
  });
  const label = element('label', '');
  label.append(check, ' Отправлено');
  row.append(title, label);

  const actions = element('div', '', 'actions');
  const link = element('a', 'Открыть', 'btn primary');
  link.href = job.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const copy = element('button', 'Скопировать', 'btn');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(job.message);
      byId('status').textContent = 'Текст скопирован';
    } catch {
      byId('status').textContent = 'Не удалось скопировать. Текст можно выделить или скачать.';
    }
  });
  const save = element('button', 'Скачать письмо', 'btn');
  save.addEventListener('click', () => download(
    new Blob([job.message], { type: 'text/plain;charset=utf-8' }), job.id + '-cover-letter.txt',
  ));
  actions.append(link, copy, save);
  const details = document.createElement('details');
  details.append(element('summary', 'Текст отклика'), element('p', job.message, 'message'), actions);
  item.append(row, element('p', job.note, 'meta'), details);
  return item;
}

function render() {
  const search = byId('query').value.trim().toLowerCase();
  const filter = byId('filter').value;
  const visible = jobs.filter(job => {
    const matchesText = [job.company, job.role, job.location].join(' ').toLowerCase().includes(search);
    return matchesText && (filter === 'all' || Boolean(sent[job.id]) === (filter === 'sent'));
  });
  byId('jobs').replaceChildren(...visible.map(jobRow));
  byId('empty').hidden = visible.length > 0;
}

async function load() {
  const status = byId('status');
  status.textContent = '';
  byId('queue').hidden = true;
  byId('cv').hidden = true;
  if (!token) {
    byId('access').hidden = false;
    return;
  }
  try {
    const response = await request();
    if (response.status === 401) {
      byId('access').hidden = false;
      status.textContent = 'Проверьте код доступа из раздела «Сообщения».';
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    jobs = data.jobs;
    localStorage.setItem('inbox_token', token);
    byId('access').hidden = true;
    byId('queue').hidden = false;
    byId('cv').hidden = !data.hasCv;
    render();
  } catch {
    status.textContent = 'Не удалось загрузить отклики. Обновите страницу.';
  }
}

byId('access').addEventListener('submit', event => {
  event.preventDefault();
  token = byId('code').value.trim();
  if (token) load();
});
byId('query').addEventListener('input', render);
byId('filter').addEventListener('change', render);
byId('cv').addEventListener('click', async () => {
  try {
    const response = await request('/cv');
    if (!response.ok) throw new Error();
    download(await response.blob(), 'Oleg-Ezhkov-CV.pdf');
  } catch {
    byId('status').textContent = 'Не удалось скачать CV.';
  }
});
load();
