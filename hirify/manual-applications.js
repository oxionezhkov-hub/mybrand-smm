const QUEUE_KEY = 'hirify:manual-applications:v1';
const API_PREFIX = '/mylife/api/manual-applications';

export async function handleManualApplications(request, env, pathname) {
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  if (!env.INBOX_ACCESS_TOKEN ||
      request.headers.get('Authorization') !== 'Bearer ' + env.INBOX_ACCESS_TOKEN) {
    return new Response(null, { status: 401, headers });
  }
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
  }
  const queue = await env.KV.get(QUEUE_KEY, 'json');
  if (pathname === API_PREFIX) {
    return Response.json({ jobs: queue?.jobs ?? [], hasCv: Boolean(queue?.cv) }, { headers });
  }
  if (pathname === API_PREFIX + '/cv' && queue?.cv) {
    return new Response(Uint8Array.from(atob(queue.cv), character => character.charCodeAt(0)), {
      headers: {
        ...headers,
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="Oleg-Ezhkov-CV.pdf"',
      },
    });
  }
  return new Response(null, { status: 404, headers });
}
