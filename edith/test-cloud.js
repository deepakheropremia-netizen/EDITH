// Run with: npm test
// Tests the hosted (Vercel) mode against fake Anthropic, GitHub and Supabase servers:
// password login, locked-by-default, GitHub tools with an allow-list, secret blocking, lessons in Supabase.
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const b64 = (t) => Buffer.from(t).toString('base64');

// ---------- one fake server for all three upstreams ----------
const anthropicReqs = [];
const githubCalls = [];
const rows = new Map();
const TREE = [
  { path: 'src', type: 'tree', sha: 't1' },
  { path: 'src/app.js', type: 'blob', sha: 'a1', size: 40 },
  { path: '.env', type: 'blob', sha: 'e1', size: 20 },
  { path: 'node_modules/x.js', type: 'blob', sha: 'n1', size: 5 },
  { path: 'logo.png', type: 'blob', sha: 'p1', size: 50 },
];
const BLOBS = { a1: 'console.log("hi")\nfind_me_please();\n', e1: 'SECRET=1\n', n1: 'x', p1: '\u0000PNG' };

const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname.startsWith('/repos/')) {
      githubCalls.push({ path: url.pathname, auth: req.headers.authorization });
      if (req.headers.authorization !== 'Bearer gh-token') return json({}, 401);
      if (url.pathname === '/repos/me/app') return json({ default_branch: 'main' });
      if (url.pathname === '/repos/me/app/git/trees/main') return json({ tree: TREE, truncated: false });
      const m = /^\/repos\/me\/app\/git\/blobs\/(\w+)$/.exec(url.pathname);
      if (m && BLOBS[m[1]] !== undefined) return json({ encoding: 'base64', content: b64(BLOBS[m[1]]) });
      return json({}, 404);
    }
    if (url.pathname.startsWith('/rest/v1/lessons')) {
      if (req.headers.apikey !== 'sb-key') return json({}, 401);
      if (req.method === 'GET') return json([...rows.values()].map((r) => ({ ...r })));
      if (req.method === 'POST') { const r = JSON.parse(body); rows.set(r.name, r); res.writeHead(201); return res.end(); }
      if (req.method === 'DELETE') { rows.delete(url.searchParams.get('name').replace('eq.', '')); res.writeHead(204); return res.end(); }
    }
    // Anthropic Messages (streaming)
    const j = JSON.parse(body);
    anthropicReqs.push(j);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    const end = (stop) => { ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }); ev('message_stop', {}); res.end(); };
    const last = j.messages.at(-1);
    const isResult = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
    const first = j.messages[0].content;
    const tool = (name, input) => {
      ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tu_1', name, input: {} } });
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
      ev('content_block_stop', { index: 0 });
      end('tool_use');
    };
    if (!isResult && first === 'search') return tool('search_code', { query: 'find_me' });
    if (!isResult && first === 'readfile') return tool('read_file', { path: 'src/app.js' });
    if (!isResult && first === 'readenv') return tool('read_file', { path: '.env' });
    if (!isResult && first === 'lesson') return tool('save_lesson', { title: 'Cloud note', content: 'Remember this.' });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } });
    ev('content_block_stop', { index: 0 });
    end('end_turn');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${mock.address().port}`;

// ---------- helpers ----------
async function start(port, env) {
  const child = spawn('node', ['server.js'], {
    cwd: here,
    env: { ...process.env, PORT: String(port), EDITH_MODE: 'cloud', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: base,
      GITHUB_API_URL: base, GITHUB_TOKEN: 'gh-token', GITHUB_REPOS: 'me/app', PROJECT_DIR: '', ...env },
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 8000);
    child.stdout.on('data', (d) => { if (String(d).includes('Edith running')) { clearTimeout(t); resolve(); } });
    child.on('exit', (c) => reject(new Error('server exited early: ' + c)));
  });
  return child;
}
const JSONH = { 'Content-Type': 'application/json' };
async function chat(port, cookie, content, repo) {
  const r = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { ...JSONH, Cookie: cookie }, body: JSON.stringify({ messages: [{ role: 'user', content }], repo, web: false }),
  });
  if (r.status !== 200) return { status: r.status, body: await r.json() };
  const events = (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ e: /event: (.*)/.exec(b)[1], d: JSON.parse(/data: (.*)/.exec(b)[1]) }));
  return { status: 200, events, text: events.filter((x) => x.e === 'text').map((x) => x.d.delta).join('') };
}

let passed = 0;
const ok = (n) => { passed++; console.log('ok  -', n); };
const kids = [];

try {
  // 1. no password configured: everything is locked
  const s0 = await start(3941, { APP_PASSWORD: '' }); kids.push(s0);
  assert.equal((await fetch('http://127.0.0.1:3941/api/project')).status, 503);
  assert.equal((await fetch('http://127.0.0.1:3941/')).status, 503);
  const s0b = await start(3942, { APP_PASSWORD: 'short' }); kids.push(s0b);
  assert.equal((await fetch('http://127.0.0.1:3942/api/project')).status, 503);
  ok('locked when APP_PASSWORD is missing or too short');
  s0.kill(); s0b.kill();

  // 2. login flow
  const P = 3943, U = `http://127.0.0.1:${P}`;
  const s = await start(P, { APP_PASSWORD: 'correct horse battery', SUPABASE_URL: base, SUPABASE_SERVICE_KEY: 'sb-key' }); kids.push(s);
  assert.equal((await fetch(`${U}/api/project`)).status, 401);
  const home = await fetch(`${U}/`, { redirect: 'manual' });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/login.html');
  assert.equal((await fetch(`${U}/login.html`)).status, 200);
  ok('unauthenticated users get 401 on the API and are redirected to the login page');

  const bad = await fetch(`${U}/api/login`, { method: 'POST', headers: JSONH, body: JSON.stringify({ password: 'wrong' }) });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);
  const good = await fetch(`${U}/api/login`, { method: 'POST', headers: JSONH, body: JSON.stringify({ password: 'correct horse battery' }) });
  assert.equal(good.status, 200);
  const setCookie = good.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /Secure/); assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  ok('wrong password refused; right password sets an HttpOnly, Secure, SameSite=Strict cookie');

  const proj = await (await fetch(`${U}/api/project`, { headers: { Cookie: cookie } })).json();
  assert.equal(proj.cloud, true); assert.deepEqual(proj.repos, ['me/app']); assert.equal(proj.lessons, true);
  assert.equal((await fetch(`${U}/api/project`, { headers: { Cookie: cookie.slice(0, -3) + 'xyz' } })).status, 401);
  ok('valid cookie works, tampered cookie is rejected');

  const noJson = await fetch(`${U}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'text/plain', Cookie: cookie }, body: '{}' });
  assert.equal(noJson.status, 415);
  const evil = await fetch(`${U}/api/chat`, { method: 'POST', headers: { ...JSONH, Cookie: cookie, Origin: 'https://evil.example' }, body: '{}' });
  assert.equal(evil.status, 403);
  ok('rejects non-JSON posts and cross-site origins');

  // 3. GitHub tools
  const sr = await chat(P, cookie, 'search', 'me/app');
  assert.equal(sr.status, 200); assert.equal(sr.text, 'Done.');
  const toolSent = anthropicReqs[0].tools.map((t) => t.name);
  for (const n of ['list_files', 'read_file', 'search_code', 'save_lesson']) assert.ok(toolSent.includes(n));
  assert.ok(anthropicReqs[0].tools.find((t) => t.name === 'read_file').input_schema.properties.repo);
  assert.match(anthropicReqs[0].system, /Current repository .*me\/app/);
  const result = JSON.stringify(anthropicReqs[1].messages.at(-1).content);
  assert.match(result, /src\/app\.js:2: find_me_please/);
  assert.ok(githubCalls.every((c) => c.auth === 'Bearer gh-token'));
  assert.ok(!githubCalls.some((c) => /blobs\/(e1|n1|p1)/.test(c.path)), 'did not fetch ignored, secret or binary files');
  ok('search_code runs on the GitHub repo, skips secrets, node_modules and binaries');

  anthropicReqs.length = 0;
  await chat(P, cookie, 'readfile', 'me/app');
  assert.match(JSON.stringify(anthropicReqs[1].messages.at(-1).content), /1  console\.log/);
  ok('read_file returns numbered lines from GitHub');

  anthropicReqs.length = 0;
  await chat(P, cookie, 'readenv', 'me/app');
  const envRes = anthropicReqs[1].messages.at(-1).content[0];
  assert.equal(envRes.is_error, true); assert.match(envRes.content, /secrets/);
  assert.ok(!githubCalls.some((c) => c.path.endsWith('/blobs/e1')));
  ok('.env is never read from GitHub');

  const notAllowed = await chat(P, cookie, 'search', 'someone/else');
  assert.equal(notAllowed.status, 400); assert.match(notAllowed.body.error, /not allowed/);
  ok('repositories outside GITHUB_REPOS are refused');

  // 4. lessons in Supabase
  await chat(P, cookie, 'lesson', 'me/app');
  assert.equal(rows.size, 1);
  const list = await (await fetch(`${U}/api/lessons`, { headers: { Cookie: cookie } })).json();
  assert.equal(list[0].name, 'cloud-note');
  const del = await fetch(`${U}/api/lessons/cloud-note`, { method: 'DELETE', headers: { ...JSONH, Cookie: cookie }, body: '{}' });
  assert.equal(del.status, 200); assert.equal(rows.size, 0);
  ok('lessons are saved to, listed from and deleted in Supabase');

  const lo = await fetch(`${U}/api/logout`, { method: 'POST', headers: { ...JSONH, Cookie: cookie }, body: '{}' });
  assert.match(lo.headers.get('set-cookie'), /Max-Age=0/);
  ok('logout clears the cookie');

  // 5. hosted without Supabase: lessons switched off
  const s2 = await start(3944, { APP_PASSWORD: 'correct horse battery', SUPABASE_URL: '', SUPABASE_SERVICE_KEY: '' }); kids.push(s2);
  const c2 = (await fetch('http://127.0.0.1:3944/api/login', { method: 'POST', headers: JSONH, body: JSON.stringify({ password: 'correct horse battery' }) })).headers.get('set-cookie').split(';')[0];
  anthropicReqs.length = 0;
  const p2 = await (await fetch('http://127.0.0.1:3944/api/project', { headers: { Cookie: c2 } })).json();
  assert.equal(p2.lessons, false);
  await chat(3944, c2, 'plain', 'me/app');
  assert.ok(!anthropicReqs[0].tools.some((t) => t.name === 'save_lesson'));
  ok('without Supabase the lesson feature is off instead of failing');
} finally {
  kids.forEach((k) => k.kill());
  mock.close();
}
console.log(`\nAll ${passed} checks passed.`);
