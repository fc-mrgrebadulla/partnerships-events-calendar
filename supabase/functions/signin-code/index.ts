// Partnerships Events Calendar: issues one-time sign-in codes (CR-06, NFR-39, NFR-40).
//
// Only the Apps Script sign-in page calls this function. It proves itself with SIGNIN_SECRET, says which
// First Circle account Google confirmed, and gets back a one-time code that signs in that account.
//
// Supabase provides SUPABASE_URL and the service key to the function; the key never leaves Supabase.
// SIGNIN_SECRET is set by hand under Edge Functions > Secrets. "Verify JWT" must be OFF for this function,
// because it checks its own secret instead.

const COMPANY_EMAIL = /^[a-z0-9._%+-]+@firstcircle\.com$/;

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

// Compares fingerprints, so the time taken says nothing about how much of a wrong secret was right.
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// The project may have the new secret keys, the older service_role key, or both.
function serviceHeaders(): Record<string, string>[] {
  const list: Record<string, string>[] = [];
  try {
    const key = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default;
    if (key) list.push({ apikey: key }); // new keys go in the apikey header only
  } catch { /* not set: use the older key */ }
  const old = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (old) list.push({ apikey: old, Authorization: 'Bearer ' + old });
  return list;
}

export async function handle(req: Request): Promise<Response> {
  if (req.method !== 'POST') return reply(405, { error: 'Not allowed.' });

  const expected = (Deno.env.get('SIGNIN_SECRET') || '').trim(); // ignore a space or line break from pasting
  if (expected.length < 32) return reply(500, { error: 'SIGNIN_SECRET is missing or too short.' });
  if (!(await sameSecret(req.headers.get('x-signin-secret') || '', expected))) {
    return reply(401, { error: 'Wrong sign-in secret.' });
  }

  const body = await req.json().catch(() => null);
  if (body?.check === true) return reply(200, { ok: true }); // used by checkSetup in the Apps Script
  const email = String(body?.email || '').trim().toLowerCase();
  if (!COMPANY_EMAIL.test(email)) return reply(400, { error: 'Not a First Circle account.' });

  for (const headers of serviceHeaders()) {
    const r = await fetch(Deno.env.get('SUPABASE_URL') + '/auth/v1/admin/generate_link', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'magiclink', email }), // no email is sent; a new user is created if needed
    });
    if (r.status === 401 || r.status === 403) continue; // this key is switched off: try the other one
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.hashed_token) {
      console.error('generate_link failed', r.status, data.error_code || '');
      return reply(502, { error: 'Could not create a sign-in code.' });
    }
    return reply(200, { code: data.hashed_token });
  }
  console.error('generate_link refused every service key');
  return reply(502, { error: 'Could not create a sign-in code.' });
}

Deno.serve(handle);
