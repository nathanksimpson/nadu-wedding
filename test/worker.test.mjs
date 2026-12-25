// API tests against an in-memory SQLite stand-in for D1. Run: npm test (Node 22.5+).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import worker, { housekeeping } from '../src/worker.js';
import { totpAt, unb64, audit } from '../src/security.js';
import { decryptBackup } from '../scripts/decrypt-backup.mjs';

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const stmt = (sql) => ({ sql, args: [], bind(...a) { this.args = a; return this; },
  first() { const r = db.prepare(sql).get(...this.args); return Promise.resolve(r ?? null); },
  all() { return Promise.resolve({ results: db.prepare(sql).all(...this.args) }); },
  run() { const r = db.prepare(sql).run(...this.args); return Promise.resolve({ meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }); } });
const env = { APP_ENV: 'staging', TRIAL_DAYS: '14', ASSETS: { fetch: () => new Response('page') },
  DB: { prepare: stmt, batch: async (list) => { db.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } } } };
const base = 'https://wed.example';
// Encryption at rest is on for the whole run (key ids k1, later k2 for rotation).
const K1 = 'k1:' + Buffer.alloc(32, 7).toString('base64'), K2 = 'k2:' + Buffer.alloc(32, 9).toString('base64');
env.DATA_KEY = K1;
// Every test request looks like a browser unless it sets its own user agent (bots are blocked).
const realFetch = worker.fetch.bind(worker);
worker.fetch = (req, e) => { const h = new Headers(req.headers); if (!h.has('user-agent')) h.set('user-agent', 'Mozilla/5.0 (test)'); return realFetch(new Request(req, { headers: h, duplex: 'half' }), e); };
const totpNow = async (secret) => totpAt(secret, Math.floor(Date.now() / 30000));
let ipCounter = 0;
async function call(path, { method = 'GET', body, sid, plan, origin = base, ip } = {}) {
  const headers = { 'content-type': 'application/json', origin, 'cf-connecting-ip': ip || '10.0.0.' + (++ipCounter % 250) };
  if (sid) headers.cookie = 'sid=' + sid;
  if (plan) headers['x-plan-id'] = String(plan);
  const r = await worker.fetch(new Request(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
  const c = r.headers.get('set-cookie'); const m = c && c.match(/sid=([^;]*)/);
  return { status: r.status, data: await r.json().catch(() => null), sid: m && m[1], headers: r.headers };
}
let failed = 0;
let r0;
const ok = (c, msg) => { if (!c) { console.error('FAIL', msg); failed++; } else console.log('ok', msg); };
const signup = (email, display, password = 'correct-horse-9') => call('/api/signup', { method: 'POST', body: { email, display, password, age14: true } });

// ---- accounts ----
r0 = await call('/api/signup', { method: 'POST', body: { email: 'a@x.com', display: 'A', password: 'correct-horse-9', agree: true } });
ok(r0.status === 400 && r0.data.error === 'age_required', 'sign-up needs the 14-or-older confirmation (no consent checkbox needed)');
ok((await signup('weak@x.com', 'W', 'password123')).data.error === 'common_password', 'common passwords rejected');
ok((await signup('weak@x.com', 'W', 'weak@x.com-pw')).data.error === 'password_has_email', 'passwords containing the email rejected');
ok((await signup('not-an-email', 'A')).status === 400, 'bad email rejected');
ok((await signup('a@x.com', 'A', 'short')).status === 400, 'short password rejected');
const nathan = (await signup('Nathan@Example.com', '나단')).sid;
ok(!!nathan, 'public sign-up works without an invite code');
let me = (await call('/api/me', { sid: nathan })).data;
ok(me.user.is_admin === true && me.user.email === 'nathan@example.com', 'first account on an empty site is admin; email lower-cased');
ok((await signup('nathan@example.com', 'dup')).status === 409, 'duplicate email rejected (case-insensitive)');
const duyeon = (await signup('duyeon@example.com', '두연')).sid;
const eve = (await signup('eve@example.com', 'Eve')).sid;
ok((await call('/api/me', { sid: eve })).data.user.is_admin === false, 'later accounts are not admin');
ok((await call('/api/login', { method: 'POST', body: { email: 'NATHAN@example.com', password: 'correct-horse-9' } })).sid, 'login by email');
ok((await call('/api/login', { method: 'POST', body: { email: 'nathan@example.com', password: 'nope-nope' } })).status === 401, 'wrong password rejected');

// sign-up rate limit per IP
let last;
for (let i = 0; i < 6; i++) last = await call('/api/signup', { method: 'POST', ip: '9.9.9.9', body: { email: `spam${i}@x.com`, display: 's', password: 'correct-horse-9', age14: true } });
ok(last.status === 429, 'sign-ups are rate-limited per IP');

// ---- plans ----
let r = await call('/api/plans', { method: 'POST', sid: nathan, body: { partner_a: '나단', partner_b: '두연' } });
const P1 = r.data.id;
ok(r.status === 200 && P1, 'create a plan');
me = (await call('/api/me', { sid: nathan })).data;
ok(me.plans.length === 1 && me.plans[0].name === '나단 & 두연' && me.plans[0].role === 'owner' && me.plans[0].access === 'trial', 'new plan: owner, trial, named from partners');
const P2 = (await call('/api/plans', { method: 'POST', sid: eve, body: { partner_a: 'Eve', partner_b: 'Mallory' } })).data.id;

ok((await call('/api/doc/guests', { method: 'PUT', sid: nathan, plan: P1, body: { value: [{ id: 'g1', name: '김' }], baseVersion: 0 } })).status === 200, 'owner writes to own plan');
ok((await call('/api/doc/guests', { method: 'PUT', sid: eve, plan: P2, body: { value: [{ id: 'e1', name: 'Eve guest' }], baseVersion: 0 } })).status === 200, 'another couple writes to their own plan');

// ---- isolation: Eve tries every way into plan 1 ----
ok((await call('/api/state', { sid: eve, plan: P1 })).status === 404, 'ISOLATION: cannot read another plan');
ok((await call('/api/doc/guests', { method: 'PUT', sid: eve, plan: P1, body: { value: [], baseVersion: 1 } })).status === 404, 'ISOLATION: cannot write another plan');
ok((await call('/api/changes?since=0', { sid: eve, plan: P1 })).status === 404, 'ISOLATION: cannot poll another plan');
ok((await call('/api/history', { sid: eve, plan: P1 })).status === 404, 'ISOLATION: cannot list another plan\'s history');
ok((await call('/api/export', { sid: eve, plan: P1 })).status === 404, 'ISOLATION: cannot export another plan');
ok((await call('/api/plan/members', { sid: eve, plan: P1 })).status === 404, 'ISOLATION: cannot see another plan\'s members');
ok((await call('/api/plan/invites', { method: 'POST', sid: eve, plan: P1, body: {} })).status === 404, 'ISOLATION: cannot invite into another plan');
const p1hist = (await call('/api/history', { sid: nathan, plan: P1 })).data.rows[0].id;
ok((await call('/api/history/' + p1hist, { sid: eve, plan: P2 })).status === 404, 'ISOLATION: cannot fetch another plan\'s history item via own plan');
ok((await call('/api/restore', { method: 'POST', sid: eve, plan: P2, body: { id: p1hist } })).status === 404, 'ISOLATION: cannot restore another plan\'s version into own plan');
const evePlanState = (await call('/api/state', { sid: eve, plan: P2 })).data;
ok(evePlanState.docs.guests.value[0].name === 'Eve guest' && Object.values(evePlanState.users).join() === 'Eve', 'ISOLATION: own state and member names only');
ok((await call('/api/state', { sid: nathan })).status === 400, 'data routes require choosing a plan');
ok((await call('/api/admin/plans', { sid: eve })).status === 404, 'non-admin cannot reach admin API');

// ---- invites & roles ----
r = await call('/api/plan/invites', { method: 'POST', sid: nathan, plan: P1, body: { role: 'editor' } });
ok(r.status === 200 && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(r.data.code) && r.data.link.includes('/?join='), 'owner creates an invite code and link');
const code = r.data.code;
ok((await call('/api/plans/join', { method: 'POST', sid: duyeon, body: { code: 'WRONG-CODE1' } })).status === 400, 'wrong invite code rejected');
ok((await call('/api/plans/join', { method: 'POST', sid: duyeon, body: { code: code.toLowerCase() } })).status === 200, 'partner joins with the code (case/dash-insensitive)');
ok((await call('/api/plans/join', { method: 'POST', sid: eve, body: { code } })).status === 400, 'invite is single-use');
ok((await call('/api/state', { sid: duyeon, plan: P1 })).status === 200, 'joined partner can read the plan');
ok((await call('/api/doc/guests', { method: 'PUT', sid: duyeon, plan: P1, body: { value: [{ id: 'g1', name: '김철수' }], baseVersion: 1 } })).status === 200, 'editor can write');
ok((await call('/api/plan/invites', { method: 'POST', sid: duyeon, plan: P1, body: {} })).status === 403, 'editor cannot create invites');
ok((await call('/api/plan', { method: 'PATCH', sid: duyeon, plan: P1, body: { name: 'x' } })).status === 403, 'editor cannot rename the plan');

const vcode = (await call('/api/plan/invites', { method: 'POST', sid: nathan, plan: P1, body: { role: 'viewer' } })).data.code;
const mom = (await signup('mom@example.com', '엄마')).sid;
await call('/api/plans/join', { method: 'POST', sid: mom, body: { code: vcode } });
ok((await call('/api/state', { sid: mom, plan: P1 })).status === 200, 'viewer can read');
r = await call('/api/doc/guests', { method: 'PUT', sid: mom, plan: P1, body: { value: [], baseVersion: 2 } });
ok(r.status === 403 && r.data.error === 'read_only', 'viewer cannot write');

// ---- 스드메 sections and plan photos ----
ok((await call('/api/doc/sdmCatalog', { method: 'PUT', sid: nathan, plan: P1, body: { value: { studios: [{ id: 's1', ko: '테스트 스튜디오', lo: 100, hi: 120 }] }, baseVersion: 0, action: 'import' } })).status === 200, 'sdmCatalog section saves');
ok((await call('/api/doc/cars', { method: 'PUT', sid: nathan, plan: P1, body: { value: [{ id: 'c1', ko: '테스트 차', en: 'Test car', notes: '', lines: [{ id: 'x', ko: '차량 가격', en: 'Car price', amount: 100 }] }], baseVersion: 0, action: 'edit' } })).status === 200, 'cars section saves');
ok((await call('/api/doc/carPlan', { method: 'PUT', sid: nathan, plan: P1, body: { value: { selected: 'c1', on: false }, baseVersion: 0, action: 'edit' } })).status === 200, 'carPlan section saves');
ok((await call('/api/doc/sdm', { method: 'PUT', sid: nathan, plan: P1, body: { value: { studio: 's1', short: ['s1'] }, baseVersion: 0 } })).status === 200, 'sdm picks section saves');
const DAY_MS = 864e5;
const putFile = (sid, plan, name, bytes, type = 'image/jpeg', q = '') => worker.fetch(new Request(base + '/api/plan/files/' + name + q, { method: 'PUT', headers: { cookie: 'sid=' + sid, origin: base, 'content-type': type, 'x-plan-id': String(plan) }, body: bytes }), env);
const getFile = (sid, plan, name) => worker.fetch(new Request(base + '/api/plan/files/' + name + '?plan=' + plan, { headers: { cookie: 'sid=' + sid } }), env);
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 250, 0, 0xff, 0xd9]);
ok((await putFile(nathan, P1, 'sdm-s1.jpg', jpg)).status === 200, 'editor uploads a plan photo');
let fr = await getFile(duyeon, P1, 'sdm-s1.jpg');
ok(fr.status === 200 && fr.headers.get('content-type') === 'image/jpeg' && Buffer.from(await fr.arrayBuffer()).equals(Buffer.from(jpg)), 'plan member downloads the same bytes');
ok((await getFile(mom, P1, 'sdm-s1.jpg')).status === 200, 'viewer can see plan photos');
ok((await putFile(mom, P1, 'sdm-x.jpg', jpg)).status === 403, 'viewer cannot upload photos');
ok((await getFile(eve, P1, 'sdm-s1.jpg')).status === 404, 'ISOLATION: cannot read another plan\'s photo');
ok((await getFile(eve, P2, 'sdm-s1.jpg')).status === 404, 'ISOLATION: photo names are per plan');
ok((await putFile(eve, P1, 'sdm-s1.jpg', jpg)).status === 404, 'ISOLATION: cannot overwrite another plan\'s photo');
ok((await worker.fetch(new Request(base + '/api/plan/files/sdm-s1.jpg?plan=' + P1), env)).status === 401, 'photos need sign-in');
ok((await putFile(nathan, P1, 'evil.html', new TextEncoder().encode('<script>'), 'text/html')).status === 415, 'only image types are accepted');
ok((await putFile(nathan, P1, '../x.jpg', jpg)).status !== 200, 'file names are restricted');
ok((await putFile(nathan, P1, 'big.jpg', new Uint8Array(800_000))).status === 413, 'oversized photos rejected');
ok((await worker.fetch(new Request(base + '/api/plan/files/sdm-s1.jpg', { method: 'DELETE', headers: { cookie: 'sid=' + nathan, origin: base, 'x-plan-id': String(P1) } }), env)).status === 200, 'editor deletes a photo');
ok((await getFile(nathan, P1, 'sdm-s1.jpg')).status === 404, 'deleted photo is gone');
await putFile(nathan, P1, 'sdm-s1.jpg', jpg);

// ---- documents (receipts, contracts, quotes): bigger files in parts ----
const pdf = new Uint8Array(1_800_000); for (let i = 0; i < pdf.length; i++) pdf[i] = (i * 31 + 7) & 255; pdf.set([0x25, 0x50, 0x44, 0x46], 0);
ok((await call('/api/doc/documents', { method: 'PUT', sid: nathan, plan: P1, body: { value: [{ id: 'd1', file: 'doc-d1.pdf', title: '웨딩홀 계약서', kind: 'contract' }], baseVersion: 0 } })).status === 200, 'documents section saves');
ok((await putFile(nathan, P1, 'doc-d1.pdf', pdf, 'application/pdf')).status === 200, 'editor uploads a 1.8 MB PDF');
ok((await call('/api/doc/contribs', { method: 'PUT', sid: nathan, plan: P1, body: { value: [{ id: 'c1', from: 'gp', to: 'gb', amount: 6000000, date: '2026-11-01', memo: '결혼 자금' }], baseVersion: 0 } })).status === 200, 'money-given section saves');
ok(db.prepare("SELECT COUNT(*) AS n FROM plan_files WHERE plan_id = ? AND name LIKE 'doc-d1.pdf%'").get(P1).n === 3, 'large document stored in parts');
fr = await worker.fetch(new Request(base + '/api/plan/files/doc-d1.pdf?plan=' + P1 + '&fn=' + encodeURIComponent('웨딩홀 계약서.pdf'), { headers: { cookie: 'sid=' + duyeon } }), env);
ok(fr.status === 200 && Buffer.from(await fr.arrayBuffer()).equals(Buffer.from(pdf)), 'member downloads the whole document back');
ok(fr.headers.get('content-disposition').startsWith('inline') && fr.headers.get('content-disposition').includes(encodeURIComponent('웨딩홀')), 'PDF opens inline with its own name');
fr = await worker.fetch(new Request(base + '/api/plan/files/doc-d1.pdf?plan=' + P1 + '&dl=1', { headers: { cookie: 'sid=' + duyeon } }), env);
ok(fr.headers.get('content-disposition').startsWith('attachment'), 'download button saves the file');
ok(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'doc_download'").get().n === 2, 'document downloads are logged');
ok((await getFile(nathan, P1, 'doc-d1.pdf.p1')).status === 404, 'parts cannot be fetched directly');
ok((await getFile(eve, P1, 'doc-d1.pdf')).status === 404, 'ISOLATION: cannot read another plan\'s document');
ok((await putFile(mom, P1, 'doc-x.pdf', pdf, 'application/pdf')).status === 403, 'viewer cannot upload documents');
ok((await putFile(nathan, P1, 'doc-x.hwp', new Uint8Array([1, 2, 3]), 'application/x-hwp')).status === 200, 'HWP documents accepted');
ok((await putFile(nathan, P1, 'sdm-x.pdf', pdf, 'application/pdf')).status === 415, 'photo names still take images only');
ok((await putFile(nathan, P1, 'doc-y.html', new TextEncoder().encode('<script>'), 'text/html')).status === 415, 'HTML is never stored as a document');
ok((await putFile(nathan, P1, 'doc-big.pdf', new Uint8Array(5_100_000), 'application/pdf')).status === 413, 'documents over 5 MB rejected');
ok((await putFile(nathan, P1, 'doc-id.txt', new TextEncoder().encode('주민번호 900101-1234568'), 'text/plain')).status === 400, 'text documents with ID numbers refused');
let us = (await call('/api/plan/file-usage', { sid: nathan, plan: P1 })).data;
ok(us.files === 3 && us.bytes === jpg.length + pdf.length + 3, 'storage usage counts files, not parts');
ok((await putFile(nathan, P1, 'doc-d1.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46, 1]), 'application/pdf')).status === 200, 'replacing a document');
ok(db.prepare("SELECT COUNT(*) AS n FROM plan_files WHERE plan_id = ? AND name LIKE 'doc-d1.pdf%'").get(P1).n === 1, 'replacing removes the old parts');
await putFile(nathan, P1, 'doc-d1.pdf', pdf, 'application/pdf');
ok((await worker.fetch(new Request(base + '/api/plan/files/doc-d1.pdf', { method: 'DELETE', headers: { cookie: 'sid=' + nathan, origin: base, 'x-plan-id': String(P1) } }), env)).status === 200, 'editor deletes a document');
ok(db.prepare("SELECT COUNT(*) AS n FROM plan_files WHERE plan_id = ? AND name LIKE 'doc-d1.pdf%'").get(P1).n === 0, 'deleting removes every part');
await putFile(nathan, P1, 'doc-d1.pdf', pdf, 'application/pdf');
const members = (await call('/api/plan/members', { sid: nathan, plan: P1 })).data.members;
ok(members.length === 3 && members.map((m) => m.role).join() === 'owner,editor,viewer', 'members list with roles');
const momId = members.find((m) => m.display === '엄마').id;
ok((await call('/api/plan/members', { method: 'POST', sid: duyeon, plan: P1, body: { user_id: momId, remove: true } })).status === 403, 'editor cannot remove others');
ok((await call('/api/plan/members', { method: 'POST', sid: nathan, plan: P1, body: { user_id: momId, remove: true } })).status === 200, 'owner removes a member');
ok((await call('/api/state', { sid: mom, plan: P1 })).status === 404, 'removed member loses access immediately');
const nathanId = members.find((m) => m.display === '나단').id;
ok((await call('/api/plan/members', { method: 'POST', sid: nathan, plan: P1, body: { user_id: nathanId, role: 'editor' } })).data.error === 'last_owner', 'cannot demote the last owner');

// ---- concurrency (unchanged behaviour, now per plan) ----
const ra = await call('/api/doc/guests', { method: 'PUT', sid: nathan, plan: P1, body: { value: [{ id: 'g1', name: '김' }, { id: 'g2', name: '이' }], baseVersion: 2 } });
const rb = await call('/api/doc/guests', { method: 'PUT', sid: duyeon, plan: P1, body: { value: [{ id: 'g1', name: '김철수' }], baseVersion: 2 } });
ok(ra.status === 200 && rb.status === 409 && rb.data.version === 3, 'stale write gets 409 with the current copy');
ok((await call('/api/doc/hack', { method: 'PUT', sid: nathan, plan: P1, body: { value: 1, baseVersion: 0 } })).status === 400, 'unknown section rejected');

// ---- access: trial, expiry, payment, AI ----
ok((await call('/api/ai/status', { sid: duyeon, plan: P1 })).data.allowed === false, 'AI is off for a trial plan');
ok((await call('/api/ai/status', { sid: nathan, plan: P1 })).data.allowed === true, 'admin always has AI');
db.prepare('UPDATE plans SET trial_ends = ? WHERE id = ?').run(Date.now() - 1000, P1);
r = await call('/api/doc/guests', { method: 'PUT', sid: duyeon, plan: P1, body: { value: [], baseVersion: 3 } });
ok(r.status === 403 && r.data.error === 'plan_expired', 'expired plan is read-only');
ok((await call('/api/export', { sid: duyeon, plan: P1 })).status === 200, 'expired plan can still export');

// ---- admin two-step login ----
r = await call('/api/admin/plans', { sid: nathan });
ok(r.status === 403 && r.data.error === 'admin_2fa_required', 'admin pages need two-step login');
ok((await call('/api/account/2fa/setup', { method: 'POST', sid: nathan, body: { password: 'wrong' } })).status === 403, '2FA setup needs the password');
const setup = (await call('/api/account/2fa/setup', { method: 'POST', sid: nathan, body: { password: 'correct-horse-9' } })).data;
ok(/^[A-Z2-7]{32}$/.test(setup.secret) && setup.uri.startsWith('otpauth://totp/'), '2FA setup returns a secret and authenticator link');
ok((await call('/api/account/2fa/enable', { method: 'POST', sid: nathan, body: { code: '000000' } })).status === 400, 'wrong code does not enable 2FA');
ok((await call('/api/account/2fa/enable', { method: 'POST', sid: nathan, body: { code: await totpNow(setup.secret) } })).status === 200, '2FA enabled with a correct code');
ok(new URL(setup.uri).searchParams.get('issuer') === new URL(base).host, 'authenticator link names the site address (Apple Passwords matches the saved login by it)');
ok(String(db.prepare('SELECT totp_secret FROM users WHERE id = 1').get().totp_secret).startsWith('enc1:k1:'), '2FA secret stored encrypted');
r = await call('/api/login', { method: 'POST', body: { email: 'nathan@example.com', password: 'correct-horse-9' } });
ok(r.status === 401 && r.data.error === 'totp_required' && !r.sid, 'login asks for the code after the right password');
ok((await call('/api/login', { method: 'POST', body: { email: 'nathan@example.com', password: 'correct-horse-9', code: '123456' } })).data.error === 'bad_code', 'wrong code refused');
r = await call('/api/login', { method: 'POST', body: { email: 'nathan@example.com', password: 'correct-horse-9', code: await totpNow(setup.secret) } });
ok(r.status === 200 && r.sid, 'login with password and code');
const nathan2 = r.sid;
ok((await call('/api/me', { sid: nathan2 })).data.user.mfa === true, 'session marked as two-step');
ok((await call('/api/admin/plans', { sid: nathan })).status === 200, 'admin pages open after two-step');
db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?').run(Date.now() - 31 * 60_000, nathan2);
ok((await call('/api/me', { sid: nathan2 })).status === 401, 'admin session ends after 30 minutes idle');
ok((await call('/api/state', { sid: nathan, plan: P2 })).status === 404, 'admins cannot read a plan they are not in');
ok((await call('/api/admin/plans', { sid: nathan })).data.plans.find((p) => p.id === P1).access === 'expired', 'admin sees the plan as expired');
ok((await call(`/api/admin/plans/${P1}`, { method: 'PATCH', sid: nathan, body: { extendDays: 365, ai_enabled: true, admin_note: 'paid by transfer' } })).status === 200, 'admin records a payment and turns on AI');
me = (await call('/api/me', { sid: duyeon })).data;
ok(me.plans[0].access === 'active' && me.plans[0].writable && me.plans[0].ai, 'paid plan: active, writable, AI on');
ok((await call('/api/doc/guests', { method: 'PUT', sid: duyeon, plan: P1, body: { value: [], baseVersion: 3 } })).status === 200, 'writes work again after payment');
ok((await call(`/api/admin/plans/${P1}`, { method: 'PATCH', sid: eve, body: { extendDays: 9999 } })).status === 404, 'non-admin cannot extend a plan');

// ---- import is the paid add-on; export is free ----
ok((await call('/api/export', { sid: eve, plan: P2 })).status === 200, 'export is free for any member (개인정보보호법 제35조)');
r = await call('/api/doc/guests', { method: 'PUT', sid: eve, plan: P2, body: { value: [{ id: 'x' }], baseVersion: 1, action: 'import' } });
ok(r.status === 402 && r.data.error === 'addon_required', 'import needs the add-on');
ok((await putFile(eve, P2, 'imp.jpg', jpg, 'image/jpeg', '?import=1')).status === 402, 'photos from an import file need the add-on');
db.prepare('UPDATE plans SET paid_until = ? WHERE id = ?').run(Date.now() + 30 * DAY_MS, P2);
await call(`/api/admin/plans/${P2}`, { method: 'PATCH', sid: nathan, body: { io_enabled: true } });
ok((await call('/api/doc/guests', { method: 'PUT', sid: eve, plan: P2, body: { value: [{ id: 'x' }], baseVersion: 1, action: 'import' } })).status === 200, 'import works with the add-on');

// ---- ID numbers ----
r = await call('/api/doc/giftLog', { method: 'PUT', sid: eve, plan: P2, body: { value: [{ id: 'a', memo: '주민번호 900101-1234567' }], baseVersion: 0 } });
ok(r.status === 400 && r.data.error === 'id_number', 'resident registration numbers are refused');
r = await call('/api/doc/giftLog', { method: 'PUT', sid: eve, plan: P2, body: { value: [{ id: 'a', memo: '010-1234-5678 · 2026-05-09 · 110-123-456789' }], baseVersion: 0 } });
ok(r.status === 200 && !r.data.warn, 'phone numbers, dates and account-style numbers are fine');
r = await call('/api/doc/vendors', { method: 'PUT', sid: eve, plan: P2, body: { value: [{ id: 'v', memo: 'card 4111 1111 1111 1111' }], baseVersion: 0 } });
ok(r.status === 200 && r.data.warn && r.data.warn.includes('card'), 'card numbers are saved with a warning');

// ---- encryption at rest ----
const rawDoc = db.prepare("SELECT value FROM plan_docs WHERE plan_id = ? AND key = 'guests'").get(P2).value;
ok(rawDoc.startsWith('enc1:k1:') && !rawDoc.includes('"x"'), 'sections are stored encrypted');
ok(db.prepare('SELECT COUNT(*) AS n FROM plan_history WHERE value NOT LIKE ?').get('enc1:%').n === 0, 'history is stored encrypted');
ok(String(db.prepare('SELECT data FROM plan_files LIMIT 1').get().data).startsWith('enc1:k1:'), 'photos are stored encrypted');
ok((await call('/api/state', { sid: eve, plan: P2 })).data.docs.guests.value[0].id === 'x', 'encrypted sections read back normally');
// rotate k1 → k2
env.DATA_KEY = K2; env.DATA_KEY_PREV = K1;
ok((await call('/api/state', { sid: eve, plan: P2 })).data.docs.guests.value[0].id === 'x', 'old-key data still readable while rotating');
let re; do { re = (await call('/api/admin/reencrypt', { method: 'POST', sid: nathan })).data; } while (re.done);
ok(Object.values(re.remaining).every((x) => x === 0), 're-encrypt moves every row to the new key');
delete env.DATA_KEY_PREV;
ok((await call('/api/state', { sid: eve, plan: P2 })).data.docs.guests.value[0].id === 'x' && (await getFile(nathan, P1, 'sdm-s1.jpg')).status === 200, 'everything readable with only the new key');
const sec = (await call('/api/admin/security', { sid: nathan })).data;
ok(sec.encryption.on && sec.encryption.id === 'k2' && sec.plaintext.plan_docs === 0, 'admin security status shows encryption on');

// ---- full backup (admin only) restores into an empty database ----
// a long Korean section (over 100 KB) with quotes and emoji must survive being cut into pieces
await call('/api/doc/tasks', { method: 'PUT', sid: nathan, plan: P1, body: { value: [{ id: 't1', text: "견적 '비교' 💍".repeat(8000) }], baseVersion: 0 } });
ok((await call('/api/admin/backup', { method: 'POST', sid: eve, body: { reason: 'x', passphrase: 'long enough pass' } })).status === 404, 'non-admin cannot download the full backup');
ok((await call('/api/admin/backup', { method: 'POST' })).status === 401, 'signed-out visitors cannot download the full backup');
ok((await call('/api/admin/backup', { method: 'POST', sid: nathan, body: { passphrase: 'long enough pass' } })).data.error === 'reason_required', 'backup needs a reason');
ok((await call('/api/admin/backup', { method: 'POST', sid: nathan, body: { reason: 'before release', passphrase: 'short' } })).data.error === 'weak_passphrase', 'backup needs a 12+ character passphrase');
{
  const res = await worker.fetch(new Request(base + '/api/admin/backup', { method: 'POST', headers: { cookie: 'sid=' + nathan, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'before release', passphrase: 'correct horse battery' }) }), env);
  const file = await res.text();
  ok(res.status === 200 && /attachment; filename="nadu-wedding-staging-backup-\d{8}-\d{4}\.nadubackup"/.test(res.headers.get('content-disposition') || ''), 'backup downloads as a dated encrypted file');
  ok(!file.includes('INSERT') && !file.includes('nathan@example.com'), 'backup file is unreadable without the passphrase');
  let wrongPass = false; try { await decryptBackup(file, 'wrong passphrase!!'); } catch { wrongPass = true; }
  ok(wrongPass, 'wrong passphrase cannot open the backup');
  const sql = await decryptBackup(file, 'correct horse battery');
  ok(!sql.includes(nathan) && !/INSERT OR REPLACE INTO "sessions"/.test(sql), 'backup leaves out sign-in sessions');
  ok(sql.split('\n').every((l) => Buffer.byteLength(l) < 100_000), 'no backup statement is over D1\'s 100 KB limit');
  ok(db.prepare("SELECT COUNT(*) AS n FROM plan_files WHERE name LIKE 'doc-d1.pdf%'").get().n === 3 && /-- rows: \{.*"plan_files":\d+/.test(sql.slice(-400)), 'backup includes documents and ends with its row counts');
  const restored = new DatabaseSync(':memory:'); restored.exec(sql);
  const tables = ['users', 'plans', 'plan_members', 'plan_invites', 'plan_docs', 'plan_history', 'plan_files', 'audit_log'];
  // The backup logs itself after the file is built, so the live log has rows the backup can't contain.
  const upTo = (t) => t === 'audit_log' ? ` WHERE id <= ${restored.prepare('SELECT MAX(id) AS m FROM audit_log').get().m}` : '';
  const same = tables.every((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}${upTo(t)} ORDER BY rowid`).all()) === JSON.stringify(restored.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  ok(same, 'backup restores every account, plan, section and history row exactly');
  const names = (d) => d.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map((x) => x.name).join();
  ok(names(restored) === names(db), 'a backup alone recreates every table and index, so sign-in works after a restore');
  const again = new DatabaseSync(':memory:'); again.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')); again.exec(sql); again.exec(sql);
  ok(again.prepare('SELECT COUNT(*) AS n FROM plan_history').get().n === db.prepare('SELECT COUNT(*) AS n FROM plan_history').get().n, 'backup can be loaded onto an existing schema, even twice');
}

// ---- backup codes ----
{
  const sam = (await signup('sam@example.com', 'Sam')).sid, pw = 'correct-horse-9';
  const s2 = (await call('/api/account/2fa/setup', { method: 'POST', sid: sam, body: { password: pw } })).data;
  const en = (await call('/api/account/2fa/enable', { method: 'POST', sid: sam, body: { code: await totpNow(s2.secret) } })).data;
  const row = () => db.prepare("SELECT id, totp_backup FROM users WHERE email = 'sam@example.com'").get();
  ok(en.codes.length === 10 && new Set(en.codes).size === 10 && en.codes.every((c) => /^\d{5} \d{5}$/.test(c)), 'turning on 2FA gives ten backup codes');
  ok(String(row().totp_backup).startsWith('enc1:') && !String(row().totp_backup).includes(en.codes[0]), 'backup codes are stored encrypted (and only as hashes)');
  const inWith = (code) => call('/api/login', { method: 'POST', body: { email: 'sam@example.com', password: pw, code } });
  let x = await inWith(en.codes[0]); ok(x.status === 200 && x.sid, 'a backup code signs in');
  ok((await call('/api/me', { sid: x.sid })).data.user.backup_left === 9, 'nine codes left');
  ok((await inWith(en.codes[0])).status === 401, 'a used backup code is refused');
  const both = await Promise.all([inWith(en.codes[1]), inWith(en.codes[1])]); ok(both.filter((y) => y.status === 200).length === 1, 'the same code sent twice at once works only once');
  // password reset keeps the second step
  const mk = async () => (await call('/api/admin/reset-link', { method: 'POST', sid: nathan, body: { user_id: row().id } })).data.link.split('reset=')[1];
  const tk = await mk(), np = 'fresh-strong-pass-3';
  x = await call('/api/reset', { method: 'POST', body: { token: tk, password: np } }); ok(x.status === 401 && x.data.error === 'totp_required' && !x.sid, 'password reset asks for the code when 2FA is on');
  x = await call('/api/reset', { method: 'POST', body: { token: tk, password: np, code: '000000' } }); ok(x.status === 401 && x.data.error === 'bad_code' && !x.sid, 'password reset refuses a wrong code');
  ok((await inWith(await totpNow(s2.secret))).status === 200, 'the old password still works until the reset finishes');
  x = await call('/api/reset', { method: 'POST', body: { token: tk, password: np, code: en.codes[2] } }); ok(x.status === 200 && x.sid, 'password reset works with a backup code');
  ok((await call('/api/account/2fa/codes', { method: 'POST', sid: x.sid, body: { password: np, code: '123456' } })).status === 400, 'new backup codes need a valid code');
  const fresh = (await call('/api/account/2fa/codes', { method: 'POST', sid: x.sid, body: { password: np, code: await totpNow(s2.secret) } })).data.codes;
  ok(fresh.length === 10 && (await call('/api/account/2fa/disable', { method: 'POST', sid: x.sid, body: { password: np, code: en.codes[3] } })).status === 400, 'making new codes cancels the old ones');
  const tk2 = await mk(); let last2; for (let i = 0; i < 6; i++) last2 = await call('/api/reset', { method: 'POST', body: { token: tk2, password: np, code: '111111' } });
  ok(last2.status === 429, 'guessing codes on a reset link is locked after 5 tries');
  ok((await call('/api/account/2fa/disable', { method: 'POST', sid: x.sid, body: { password: np, code: fresh[0] } })).status === 200 && row().totp_backup === null, 'a backup code can turn 2FA off, which removes the codes');
}

// ---- password reset ----
r = await call('/api/forgot', { method: 'POST', body: { email: 'nobody@example.com' } });
ok(r.status === 200 && r.data.ok, 'forgot-password answers ok for unknown emails (no account fishing)');
const duyeonId = members.find((m) => m.display === '두연').id;
const link = (await call('/api/admin/reset-link', { method: 'POST', sid: nathan, body: { user_id: duyeonId } })).data.link;
ok(link && link.includes('/?reset='), 'admin can create a reset link when email is not set up');
const token = link.split('reset=')[1];
ok((await call('/api/reset', { method: 'POST', body: { token: 'bad', password: 'new-strong-pass-1' } })).status === 400, 'bad reset token rejected');
r = await call('/api/reset', { method: 'POST', body: { token, password: 'new-strong-pass-1' } });
ok(r.status === 200 && r.sid, 'reset sets a new password and signs in');
ok((await call('/api/me', { sid: duyeon })).status === 401, 'reset signs out old sessions');
ok((await call('/api/reset', { method: 'POST', body: { token, password: 'another-pass-2' } })).status === 400, 'reset link works only once');
ok((await call('/api/login', { method: 'POST', body: { email: 'duyeon@example.com', password: 'new-strong-pass-1' } })).sid, 'login with the new password');

// ---- invite-only sign-up ----
env.SIGNUP_OPEN = 'false'; env.CF_VERSION = { id: 'rel-1' };
ok((await call('/api/env')).data.signupOpen === false, 'site says sign-up is closed');
r = await call('/api/signup', { method: 'POST', body: { email: 'stranger@example.com', display: 'S', password: 'correct-horse-9', age14: true } });
ok(r.status === 403 && r.data.error === 'signup_closed', 'strangers cannot sign up');
ok((await call('/api/signup', { method: 'POST', body: { email: 'stranger@example.com', display: 'S', password: 'correct-horse-9', age14: true, invite: 'AAAAA-BBBBB' } })).status === 403, 'a made-up code does not help');
const code2 = (await call('/api/plan/invites', { method: 'POST', sid: nathan, plan: P1, body: { role: 'viewer' } })).data.code;
r = await call('/api/signup', { method: 'POST', body: { email: 'aunt@example.com', display: '이모', password: 'correct-horse-9', age14: true, invite: code2 } });
ok(r.status === 200 && (await call('/api/plans/join', { method: 'POST', sid: r.sid, body: { code: code2 } })).status === 200, 'an invited person signs up and the code still joins the plan');
ok((await call('/api/signup', { method: 'POST', body: { email: 'cousin@example.com', display: 'C', password: 'correct-horse-9', age14: true, invite: code2 } })).status === 403, 'a used code cannot open another account');
ok((await call('/api/changes?since=0', { sid: nathan, plan: P1 })).data.app === 'rel-1', 'changes report the running release');
delete env.SIGNUP_OPEN;

// ---- password change and account deletion ask for the code when 2FA is on ----
{
  const pw = 'correct-horse-9', np = 'fresh-strong-pass-4', sid = (await signup('tess@example.com', 'Tess')).sid;
  const secret = (await call('/api/account/2fa/setup', { method: 'POST', sid, body: { password: pw } })).data.secret;
  const { codes } = (await call('/api/account/2fa/enable', { method: 'POST', sid, body: { code: await totpNow(secret) } })).data;
  const left = async () => (await call('/api/me', { sid })).data.user.backup_left;
  const change = (body) => call('/api/account', { method: 'PATCH', sid, body }), del = (body) => call('/api/account', { method: 'DELETE', sid, body });
  let x = await change({ password: pw, newPassword: np }); ok(x.status === 403 && x.data.error === 'totp_required', 'password change asks for the code when 2FA is on');
  x = await change({ password: pw, newPassword: np, code: '000000' }); ok(x.data.error === 'bad_code', 'password change refuses a wrong code');
  x = await change({ password: pw, newPassword: 'short', code: codes[0] }); ok(x.data.error === 'weak_password' && await left() === 10, 'a refused password does not use up a backup code');
  ok((await change({ display: 'Tess 2' })).status === 200, 'changing the name needs no code');
  ok((await change({ password: pw, newPassword: np, code: await totpNow(secret) })).status === 200, 'password change works with the code');
  x = await del({ password: np }); ok(x.status === 403 && x.data.error === 'totp_required', 'account deletion asks for the code when 2FA is on');
  for (let i = 0; i < 5; i++) x = await del({ password: np, code: '111111' });
  ok(x.status === 429 && !!db.prepare("SELECT 1 FROM users WHERE email = 'tess@example.com'").get(), 'guessing codes on account deletion is locked, and nothing is deleted');
  db.prepare("DELETE FROM login_attempts WHERE username = 'tess@example.com'").run();
  ok((await del({ password: np, code: codes[1] })).status === 200 && !db.prepare("SELECT 1 FROM users WHERE email = 'tess@example.com'").get(), 'account deletion works with a backup code');
}

// ---- encryption: abandoned 2FA setup, missing or wrong key, damaged values ----
{
  const good = env.DATA_KEY, state = () => call('/api/state', { sid: eve, plan: P2 }), locked = (x) => x.status === 503 && x.data.error === 'data_locked';
  db.prepare("UPDATE users SET totp_pending = 'PLAINSECRET' WHERE email = 'eve@example.com'").run();
  ok((await call('/api/admin/security', { sid: nathan })).data.plaintext.totp === 1, 'an abandoned 2FA setup counts as not yet encrypted');
  let x; do { x = (await call('/api/admin/reencrypt', { method: 'POST', sid: nathan })).data; } while (x.done);
  ok(String(db.prepare("SELECT totp_pending AS v FROM users WHERE email = 'eve@example.com'").get().v).startsWith('enc1:') && x.remaining.totp === 0, 'Encrypt now covers an abandoned 2FA setup');
  delete env.DATA_KEY; ok(locked(await state()), 'missing key: a clear answer instead of a server error');
  env.DATA_KEY = 'k2:' + Buffer.alloc(32, 1).toString('base64'); ok(locked(await state()), 'wrong key under the same id: same clear answer');
  const photo = await getFile(nathan, P1, 'sdm-s1.jpg'); ok(photo.status === 503 && (await photo.json()).error === 'data_locked', 'file downloads give the same answer');
  env.DATA_KEY = 'k2:not base64!'; const before = db.prepare('SELECT COUNT(*) AS n FROM plan_docs').get().n;
  ok(locked(await call('/api/doc/tasks', { method: 'PUT', sid: eve, plan: P2, body: { value: [], baseVersion: 0 } })) && db.prepare('SELECT COUNT(*) AS n FROM plan_docs').get().n === before, 'a malformed key never saves data unencrypted');
  env.DATA_KEY = good; ok((await state()).status === 200, 'data opens again once the key is back');
}

// ---- account deletion ----
const solo = (await signup('solo@example.com', 'Solo')).sid;
const P3 = (await call('/api/plans', { method: 'POST', sid: solo, body: { partner_a: 'S' } })).data.id;
await call('/api/doc/guests', { method: 'PUT', sid: solo, plan: P3, body: { value: [{ id: 's' }], baseVersion: 0 } });
ok((await call('/api/account', { method: 'DELETE', sid: solo, body: { password: 'wrong' } })).status === 403, 'account deletion needs the password');
ok((await call('/api/account', { method: 'DELETE', sid: solo, body: { password: 'correct-horse-9' } })).status === 200, 'account deleted');
ok(!db.prepare('SELECT 1 FROM plans WHERE id = ?').get(P3) && !db.prepare('SELECT 1 FROM plan_docs WHERE plan_id = ?').get(P3), 'last member leaving deletes the plan and its data');
ok(!!db.prepare('SELECT 1 FROM plans WHERE id = ?').get(P1), 'other plans untouched');

// ---- audit log ----
const backupLogged = db.prepare("SELECT detail FROM audit_log WHERE action = 'admin_backup'").get();
ok(backupLogged && backupLogged.detail === 'before release', 'backup reason is in the access log');
for (const a of ['signup', 'login', 'login_fail', '2fa_on', 'export', 'import', 'member_remove', 'invite_create', 'join', 'admin_plan_update', 'password_reset', 'account_delete'])
  if (!db.prepare('SELECT 1 FROM audit_log WHERE action = ?').get(a)) ok(false, 'audit log has ' + a);
ok(true, 'audit log records sign-ins, exports, imports, membership, admin and account actions');
let v = (await call('/api/admin/audit/verify', { sid: nathan })).data;
ok(v.ok && v.rows > 10, 'audit log verifies');
{ // each row is checked with the key that signed it
  const good = env.DATA_KEY, verify = async () => (await call('/api/admin/audit/verify', { sid: nathan })).data;
  const k1 = db.prepare("SELECT id, detail FROM audit_log WHERE mac LIKE 'k1:%' ORDER BY id LIMIT 1").get();
  ok(v.unverified > 0, 'rows signed with a removed key are reported, not passed as verified');
  env.DATA_KEY_PREV = K1; let y = await verify(); ok(y.ok && y.unverified < v.unverified, 'rows signed with the previous key verify while it is set');
  db.prepare("UPDATE audit_log SET detail = 'edited' WHERE id = ?").run(k1.id);
  y = await verify(); ok(y.tampered.includes(k1.id), 'an edited row under the previous key is detected');
  db.prepare('UPDATE audit_log SET detail = ? WHERE id = ?').run(k1.detail, k1.id); delete env.DATA_KEY_PREV;
  delete env.DATA_KEY; await audit(env, null, { action: 'export', detail: 'before any key' }); env.DATA_KEY = good;
  y = await verify(); ok(y.ok && y.unverified === v.unverified + 1, 'rows logged before the key was set are not called tampered');
}
const auditList = (await call('/api/admin/audit?kind=downloads', { sid: nathan })).data;
ok(auditList.rows.length && auditList.rows.every((x) => ['export', 'export_csv', 'import', 'admin_backup', 'admin_notify_list'].includes(x.action)), 'admin review screen filters downloads');
const lastRow = db.prepare('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1').get().id;
db.prepare("UPDATE audit_log SET detail = 'edited' WHERE id = ?").run(lastRow - 2);
v = (await call('/api/admin/audit/verify', { sid: nathan })).data;
ok(!v.ok && v.tampered.includes(lastRow - 2), 'an edited log row is detected');
db.prepare('DELETE FROM audit_log WHERE id = ?').run(lastRow - 4);
v = (await call('/api/admin/audit/verify', { sid: nathan })).data;
ok(v.missing.some(([a, b]) => a <= lastRow - 4 && lastRow - 4 <= b), 'a deleted log row is detected');
ok((await call('/api/admin/notify-list?plan=all', { sid: nathan })).data.emails.length >= 3, 'admin can list emails for a breach notice');

// ---- login lockout ----
await signup('lock@example.com', 'L');
for (let i = 0; i < 5; i++) await call('/api/login', { method: 'POST', body: { email: 'lock@example.com', password: 'nope-nope-1' } });
r = await call('/api/login', { method: 'POST', body: { email: 'lock@example.com', password: 'correct-horse-9' } });
ok(r.status === 429 && r.data.retryMinutes >= 1, '5 failed logins lock the account for 15 minutes');

// ---- read rate limit ----
const reader = (await signup('reader@example.com', 'R')).sid;
const PR = (await call('/api/plans', { method: 'POST', sid: reader, body: {} })).data.id;
let limited = null;
for (let i = 0; i < 130 && !limited; i++) { const x = await call('/api/state', { sid: reader, plan: PR, ip: '7.7.7.7' }); if (x.status === 429) limited = i; }
ok(limited !== null && limited >= 100, 'bulk reads are slowed down (normal use is far below the limit)');
for (let i = 0; i < 2; i++) await call('/api/state', { sid: reader, plan: PR, ip: '7.7.7.7' });
r = await call('/api/state', { sid: reader, plan: PR, ip: '7.7.7.7' });
ok(r.status === 429 && db.prepare("SELECT 1 FROM audit_log WHERE action = 'read_lockout' AND user_id = (SELECT id FROM users WHERE email = 'reader@example.com')").get(), 'repeated bulk reads lock reading and are logged');

// ---- bots, robots.txt, headers ----
const botReq = (path, ua) => realFetch(new Request(base + path, { headers: { 'user-agent': ua } }), env);
ok((await botReq('/', 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)')).status === 403, 'GPTBot is blocked');
ok((await botReq('/api/env', 'ClaudeBot/1.0')).status === 403, 'ClaudeBot is blocked');
ok((await botReq('/api/env', 'python-requests/2.32')).status === 403, 'scripts are blocked');
ok((await botReq('/api/env', '')).status === 403, 'API calls without a browser are blocked');
const robots = await botReq('/robots.txt', 'GPTBot');
ok(robots.status === 200 && /User-agent: GPTBot\nDisallow: \//.test(await robots.text()), 'robots.txt disallows AI crawlers (and they can read it)');
const page = await worker.fetch(new Request(base + '/'), env);
ok(page.headers.get('x-frame-options') === 'DENY' && /max-age=31536000/.test(page.headers.get('strict-transport-security')) && /noai/.test(page.headers.get('x-robots-tag')), 'pages carry security and no-AI headers');
const apiH = await worker.fetch(new Request(base + '/api/env'), env);
ok(apiH.headers.get('x-content-type-options') === 'nosniff' && apiH.headers.get('referrer-policy'), 'API responses carry security headers');

// ---- sign-up closed (staging) ----
env.SIGNUP_OPEN = 'false';
ok((await signup('late@example.com', 'Late')).data.error === 'signup_closed', 'sign-up can be closed (staging)');
delete env.SIGNUP_OPEN;

// ---- retention (expired plans) ----
const old = (await signup('old@example.com', 'Old')).sid;
const PO = (await call('/api/plans', { method: 'POST', sid: old, body: {} })).data.id;
db.prepare('UPDATE plans SET trial_ends = ?, status = ? WHERE id = ?').run(Date.now() - 340 * DAY_MS, 'trial', PO);
let hk = await housekeeping(env);
ok(hk.warned === 0 && !db.prepare('SELECT warned_at FROM plans WHERE id = ?').get(PO).warned_at, 'no warning (and so no deletion) while email is not set up');
env.RESEND_API_KEY = 'test'; env.MAIL_FROM = 'test@example.com';
const sent = []; const realGlobalFetch = globalThis.fetch;
globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body)); return new Response('{}', { status: 200 }); };
hk = await housekeeping(env);
ok(hk.warned === 1 && sent.length === 1 && sent[0].to[0] === 'old@example.com', 'warning email 30 days before deletion');
hk = await housekeeping(env, Date.now() + 10 * DAY_MS);
ok(hk.deleted === 0, 'not deleted before the date');
hk = await housekeeping(env, Date.now() + 31 * DAY_MS);
ok(hk.deleted === 1 && !db.prepare('SELECT 1 FROM plans WHERE id = ?').get(PO), 'expired plan deleted a year after it ended');
ok(!!db.prepare('SELECT 1 FROM plans WHERE id = ?').get(P1), 'active plans untouched by retention');
globalThis.fetch = realGlobalFetch; delete env.RESEND_API_KEY; delete env.MAIL_FROM;
db.prepare('UPDATE audit_log SET keep_until = ? WHERE id <= 3').run(Date.now() - 1);
hk = await housekeeping(env);
ok(hk.auditPurged === 3, 'old access-log rows are purged');
// (the run 31 days ahead also cleared every session older than 30 days, so sign in again)
const nathan3 = (await call('/api/login', { method: 'POST', body: { email: 'nathan@example.com', password: 'correct-horse-9', code: await totpNow(setup.secret) } })).sid;
ok((await call('/api/admin/audit/verify', { sid: nathan3 })).data.missing.every(([a]) => a > 3), 'purged rows are not reported as tampering');

// ---- misc ----
const bad = await worker.fetch(new Request(base + '/api/doc/guests', { method: 'PUT', headers: { origin: 'https://evil.example', cookie: 'sid=' + nathan3, 'x-plan-id': String(P1), 'content-type': 'application/json' }, body: '{"value":[],"baseVersion":4}' }), env);
ok(bad.status === 403, 'cross-site write blocked');
const envR = await call('/api/env');
ok(envR.data.env === 'staging' && envR.data.trialDays === 14, 'environment info is public');
await call('/api/logout', { method: 'POST', sid: nathan3 });
ok((await call('/api/me', { sid: nathan3 })).status === 401, 'logout ends session');

// ---- photo-reading trial (staging, site admin only) ----
{
  const qt = await signup('quote@x.com', 'Q'), img = { mime: 'image/jpeg', data: 'AAAA' }, post = (model, image = img) => call('/api/quote-test', { method: 'POST', sid: qt.sid, body: { model, image } });
  ok((await post('clairic')).status === 404, 'photo test is hidden from ordinary accounts');
  db.prepare("UPDATE users SET is_admin = 1 WHERE email = 'quote@x.com'").run();
  ok((await post('clairic')).status === 503, 'photo test says when AI is not connected');
  let sent; env.AI = { run: async (m, body) => { sent = [m, body]; return m.includes('clairic') ? { answers: { hall_fee: { type: 'number', value: 4000000, confidence: 0.98 }, tent: { type: 'number', value: null, confidence: 0.9 } } } : { choices: [{ message: { content: 'Here: {"hall_fee":"4,000,000","tent":null}' } }] }; } };
  const a = await post('clairic'), g = await post('gemma');
  ok(a.data.values.hall_fee.value === 4000000 && a.data.values.hall_fee.confidence === 0.98 && a.data.values.tent.value === null, 'photo test reads Clairic answers');
  ok(g.data.values.hall_fee.value === 4000000 && g.data.values.tent.value === null && sent[0].includes('gemma'), 'photo test reads Gemma answers');
  ok((await post('other')).status === 400 && (await post('clairic', { mime: 'text/html', data: 'AAAA' })).status === 400, 'photo test refuses other models and files');
  env.AI.run = async () => { throw new Error('4006: daily free allocation'); };
  const e = await post('flash'); ok(e.status === 200 && e.data.values === null && /4006/.test(e.data.error), 'photo test shows the model error');
  env.APP_ENV = 'production';
  ok((await post('clairic')).status === 404, 'photo test does not exist on live');
  ok((await worker.fetch(new Request(base + '/quote-test'), env)).status === 404, 'photo test page does not exist on live');
  env.APP_ENV = 'staging'; delete env.AI;
}

if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
console.log('all worker tests pass');
