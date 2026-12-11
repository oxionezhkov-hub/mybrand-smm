const QUEUE_KEY = 'hirify:manual-applications:v1';
const API_PREFIX = '/mylife/api/manual-applications';
const JOB_PREFIX = 'hirify:manual-applications:job:';
const MANAGED_BY_AGENT_KEY = 'hirify:manual-applications:managed-by-agent';

function summary({ id, company, role, location, url, note }) {
  return { id, company, role, location, url, note };
}

export async function handleManualApplications(request, env, pathname) {
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  if (!env.INBOX_ACCESS_TOKEN ||
      request.headers.get('Authorization') !== 'Bearer ' + env.INBOX_ACCESS_TOKEN) {
    return new Response(null, { status: 401, headers });
  }
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
  }
  if (pathname === API_PREFIX) {
    const [queue, managedIds] = await Promise.all([
      env.KV.get(QUEUE_KEY, 'json'),
      env.KV.get(MANAGED_BY_AGENT_KEY, 'json'),
    ]);
    const jobs = new Map((queue?.jobs ?? []).map(job => [job.id, summary(job)]));
    let cursor;
    do {
      const page = await env.KV.list({ prefix: JOB_PREFIX, cursor });
      for (const { metadata } of page.keys) {
        if (metadata?.id) jobs.set(metadata.id, summary(metadata));
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    for (const id of managedIds ?? []) jobs.delete(id);
    return Response.json({ jobs: [...jobs.values()] }, { headers });
  }
  const [id, format] = pathname.slice(API_PREFIX.length + 1).split('/');
  if (!/^[a-z0-9-]{1,80}$/.test(id)) return new Response(null, { status: 404, headers });
  const job = await env.KV.get(JOB_PREFIX + id, 'json');
  if (format === 'cv' && job?.cv) {
    return new Response(Uint8Array.from(atob(job.cv), character => character.charCodeAt(0)), {
      headers: {
        ...headers,
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="Oleg-Ezhkov-CV-${id}.pdf"`,
      },
    });
  }
  if (format === 'letter') {
    const queue = job ? null : await env.KV.get(QUEUE_KEY, 'json');
    const message = job?.message ?? queue?.jobs?.find(entry => entry.id === id)?.message;
    if (message) return new Response(message, { headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return new Response(null, { status: 404, headers });
}
