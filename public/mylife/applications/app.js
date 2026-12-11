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

function decision(id) {
  const value = sent[id];
  if (value === true || value === 'sent') return 'sent';
  return value === 'rejected' ? 'rejected' : 'open';
}

async function material(job, format) {
  const response = await request('/' + encodeURIComponent(job.id) + '/' + format);
  if (!response.ok) throw new Error();
  return response;
}

function action(label, operation) {
  const button = element('button', label, 'btn');
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await operation();
    } catch {
      byId('status').textContent = 'Не удалось выполнить действие. Попробуйте ещё раз.';
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function jobRow(job) {
  const item = element('li', '');
  const row = element('div', '', 'row');
  const title = element('div', '');
  title.append(element('div', job.company, 'meta'), element('h2', job.role), element('div', job.location, 'meta'));
  const select = element('select', '', 'decision');
  select.setAttribute('aria-label', 'Статус отклика: ' + job.company);
  select.append(new Option('К отклику', 'open'), new Option('Отправлено', 'sent'), new Option('Отклонено', 'rejected'));
  select.value = select.dataset.state = decision(job.id);
  select.addEventListener('change', () => {
    sent[job.id] = select.value;
    localStorage.setItem(statusKey, JSON.stringify(sent));
    render();
  });
  row.append(title, select);

  const actions = element('div', '', 'actions');
  const link = element('a', 'Открыть', 'btn primary');
  link.href = job.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const copy = action('Скопировать письмо', async () => {
    const text = material(job, 'letter').then(response => response.text());
    if (navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': text.then(value => new Blob([value], { type: 'text/plain' })),
      })]);
    } else {
      await navigator.clipboard.writeText(await text);
    }
    byId('status').textContent = 'Письмо скопировано';
  });
  const cv = action('Скачать CV', async () => {
    download(await (await material(job, 'cv')).blob(), 'Oleg-Ezhkov-CV-' + job.id + '.pdf');
  });
  const save = action('Скачать письмо', async () => {
    download(await (await material(job, 'letter')).blob(), job.id + '-cover-letter.txt');
  });
  actions.append(link, copy, cv, save);
  item.append(row, element('p', job.note, 'meta'), actions);
  return item;
}

function render() {
  const search = byId('query').value.trim().toLowerCase();
  const filter = byId('filter').value;
  const visible = jobs.filter(job => {
    const matchesText = [job.company, job.role, job.location].join(' ').toLowerCase().includes(search);
    return matchesText && (filter === 'all' || decision(job.id) === filter);
  });
  const archived = visible.filter(job => decision(job.id) !== 'open');
  byId('jobs').replaceChildren(...visible.filter(job => decision(job.id) === 'open').map(jobRow));
  byId('archived-jobs').replaceChildren(...archived.map(jobRow));
  byId('archive').hidden = archived.length === 0;
  byId('empty').hidden = visible.length > 0;
}

async function load() {
  const status = byId('status');
  status.textContent = '';
  byId('queue').hidden = true;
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
load();
