// "Save as PDF" through your own Google Drive: the DOCX is uploaded as a temporary Google Doc,
// exported by Google as a PDF (same rendering as Google Docs, real fonts, selectable text), then deleted.
//
// Uses Google Identity Services in the browser with the narrow `drive.file` scope: the app can only see
// files it created itself, never the rest of your Drive. The access token lives in memory only.
/* global __GOOGLE_CLIENT_ID__ */
const CLIENT_ID = __GOOGLE_CLIENT_ID__;
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const GDOC = 'application/vnd.google-apps.document';

export const googlePdfConfigured = !!CLIENT_ID;

let gisReady = null;
let client = null;
let token = null; // { value, expires }

// Load the Google script ahead of time, so the sign-in popup can open straight from the click.
export function preloadGoogle() {
  if (!CLIENT_ID || gisReady) return gisReady;
  gisReady = new Promise((resolve, reject) => {
    const s = Object.assign(document.createElement('script'), { src: 'https://accounts.google.com/gsi/client', async: true });
    s.onload = () => resolve();
    s.onerror = () => { gisReady = null; reject(new Error('Could not load Google sign-in.')); };
    document.head.appendChild(s);
  });
  return gisReady;
}

// Start this synchronously in the click handler: the first time it opens Google's consent popup,
// which browsers only allow directly from a click.
export function getToken() {
  if (token && token.expires > Date.now() + 60_000) return Promise.resolve(token.value);
  if (!window.google?.accounts?.oauth2) return Promise.reject(new Error('Google sign-in is still loading. Try again in a second.'));
  return new Promise((resolve, reject) => {
    client ||= google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPE, callback: () => {} });
    client.callback = r => {
      if (r.error) return reject(new Error(`Google: ${r.error_description || r.error}`));
      token = { value: r.access_token, expires: Date.now() + (Number(r.expires_in) || 3600) * 1000 };
      resolve(token.value);
    };
    client.error_callback = e => reject(new Error(e?.type === 'popup_closed' ? 'Google sign-in was closed.' : `Google sign-in failed (${e?.type || 'error'}).`));
    client.requestAccessToken({ prompt: token ? '' : undefined });
  });
}

async function api(url, opts, what) {
  const res = await fetch(url, opts);
  if (res.status === 401) token = null;
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).error?.message || ''; } catch { /* not JSON */ }
    throw new Error(`Google Drive couldn't ${what}${msg ? `: ${msg}` : ` (${res.status})`}`);
  }
  return res;
}

// onStep('upload' | 'export'): progress callbacks for the UI.
export async function docxToPdf(docxBlob, name, tokenPromise = getToken(), onStep = () => {}) {
  if (!CLIENT_ID) throw new Error('Google PDF export is not configured (GOOGLE_CLIENT_ID).');
  const access = await tokenPromise;
  const auth = { Authorization: `Bearer ${access}` };

  onStep('upload');
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name: `${name} (temporary)`, mimeType: GDOC })], { type: 'application/json' }));
  form.append('file', docxBlob);
  const up = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
    { method: 'POST', headers: auth, body: form }, 'import the document');
  const { id } = await up.json();
  try {
    onStep('export');
    const pdf = await api(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=application/pdf`,
      { headers: auth }, 'export the PDF');
    return await pdf.blob();
  } finally {
    fetch(`https://www.googleapis.com/drive/v3/files/${id}`, { method: 'DELETE', headers: auth }).catch(() => {});
  }
}
