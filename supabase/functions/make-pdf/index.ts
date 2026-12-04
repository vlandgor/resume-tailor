// make-pdf: turns the app's print-ready HTML into a real PDF file (selectable text, exact layout)
// using your own Gotenberg instance (headless Chromium), e.g. deployed from Railway's Gotenberg template.
//
// Gotenberg can't be called from a browser directly (no CORS, and its password must stay secret),
// so the app calls this function and this function calls Gotenberg.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   GOTENBERG_URL       e.g. https://gotenberg-production-xxxx.up.railway.app
//   GOTENBERG_USER      the basic-auth username from Railway
//   GOTENBERG_PASSWORD  the basic-auth password from Railway
// Deploy with JWT verification ON (only signed-in users can convert):
//   npx supabase functions deploy make-pdf

const CORS = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') || '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const fail = (error: string, status: number) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...CORS, 'content-type': 'application/json' } });

const MAX_HTML = 6_000_000; // resumes with embedded images stay well below this

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail('Method not allowed', 405);

  const base = (Deno.env.get('GOTENBERG_URL') || '').replace(/\/+$/, '');
  if (!base) return fail('The PDF converter is not set up yet (GOTENBERG_URL secret is missing).', 503);

  let html: unknown;
  try { ({ html } = await req.json()); } catch { return fail('Expected JSON { html }', 400); }
  if (typeof html !== 'string' || !html.trim()) return fail('Missing html', 400);
  if (html.length > MAX_HTML) return fail('This document is too large to convert.', 413);

  const form = new FormData();
  form.append('files', new Blob([html], { type: 'text/html' }), 'index.html');
  form.append('preferCssPageSize', 'true'); // page size and margins come from the HTML's @page rule
  form.append('printBackground', 'true');
  for (const side of ['marginTop', 'marginBottom', 'marginLeft', 'marginRight']) form.append(side, '0');
  form.append('waitDelay', '1s'); // let web fonts finish loading

  const headers: Record<string, string> = {};
  const user = Deno.env.get('GOTENBERG_USER'), pass = Deno.env.get('GOTENBERG_PASSWORD');
  if (user && pass) headers.Authorization = `Basic ${btoa(`${user}:${pass}`)}`;

  let res: Response;
  try {
    res = await fetch(`${base}/forms/chromium/convert/html`, { method: 'POST', headers, body: form });
  } catch (e) {
    return fail(`Could not reach the PDF converter: ${(e as Error).message}`, 502);
  }
  if (!res.ok) return fail(`PDF converter error ${res.status}: ${(await res.text()).slice(0, 300)}`, 502);

  // octet-stream so supabase-js hands the app a Blob (it would read application/pdf as text)
  return new Response(res.body, { headers: { ...CORS, 'content-type': 'application/octet-stream' } });
});
