// Run with: npm test
// The propose-then-approve flow: Edith can only DRAFT; nothing is applied without the Approve call,
// and it applies exactly what was shown. Local mode writes files; hosted mode opens a GitHub pull request.
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const b64 = (t) => Buffer.from(t).toString('base64');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'edith-prop-'));
const proj = path.join(tmp, 'proj'), outside = path.join(tmp, 'outside');
await fs.mkdir(proj); await fs.mkdir(outside);
await fs.writeFile(path.join(proj, 'hello.txt'), 'hello\n');
await fs.symlink(outside, path.join(proj, 'link'));

// ---------- fakes: Anthropic (drafts proposals) + GitHub ----------
const anth = [];
const gh = { posts: [], other: [], refCreated: false, drift: false };
const SCENARIOS = {
  'p-create': { title: 'Add notes', description: 'Adds a notes file.', files: [{ path: 'notes/new.txt', action: 'create', content: 'hello world\n' }] },
  'p-update': { title: 'Change hello', description: 'Edits hello.', files: [{ path: 'hello.txt', action: 'update', content: 'changed\n' }] },
  'p-gh': { title: 'Fix app', description: 'Edits the app.', files: [{ path: 'src/app.js', action: 'update', content: 'console.log("new")\n' }] },
  'p-env': { title: 'x', description: 'x', files: [{ path: '.env', action: 'create', content: 'A=1' }] },
  'p-wf': { title: 'x', description: 'x', files: [{ path: '.github/workflows/ci.yml', action: 'create', content: 'on: push' }] },
  'p-esc': { title: 'x', description: 'x', files: [{ path: '../escape.txt', action: 'create', content: 'x' }] },
  'p-link': { title: 'x', description: 'x', files: [{ path: 'link/x.txt', action: 'create', content: 'x' }] },
  'p-auth': { title: 'Touch auth', description: 'x', files: [{ path: 'auth.js', action: 'create', content: '// x\n' }] },
};
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname.startsWith('/repos/')) {
      const p = url.pathname, tok = req.headers.authorization;
      if (req.method !== 'GET') {
        if (tok !== 'Bearer gh-write') return json({ message: 'no' }, 401);
        gh.posts.push({ method: req.method, path: p, body: body ? JSON.parse(body) : null });
        if (req.method !== 'POST') { gh.other.push(p); return json({}, 405); }
        if (p.endsWith('/git/trees')) return json({ sha: 'newtree' }, 201);
        if (p.endsWith('/git/commits')) return json({ sha: 'newcommit' }, 201);
        if (p.endsWith('/git/refs')) { if (gh.refCreated) return json({ message: 'Reference already exists' }, 422); gh.refCreated = true; return json({}, 201); }
        if (p.endsWith('/pulls')) return json({ html_url: 'https://github.com/me/app/pull/7', number: 7 }, 201);
        return json({}, 404);
      }
      if (p === '/repos/me/app') return json({ default_branch: 'main' });
      if (p === '/repos/me/app/git/ref/heads/main') return json({ object: { sha: 'head1' } });
      if (p === '/repos/me/app/git/commits/head1') return json({ tree: { sha: 'tree1' } });
      if (p === '/repos/me/app/git/trees/tree1' || p === '/repos/me/app/git/trees/main') {
        return json({ truncated: false, tree: [{ path: 'src/app.js', type: 'blob', sha: gh.drift ? 'a2' : 'a1', size: 20, mode: '100644' }] });
      }
      if (p === '/repos/me/app/git/blobs/a1') return json({ encoding: 'base64', content: b64('console.log("old")\n') });
      return json({}, 404);
    }
    const j = JSON.parse(body);
    anth.push(j);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    const end = (stop) => { ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }); ev('message_stop', {}); res.end(); };
    const last = j.messages.at(-1);
    const isResult = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
    const sc = SCENARIOS[j.messages[0].content];
    if (sc && !isResult) {
      ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'propose_change', input: {} } });
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(sc) } });
      ev('content_block_stop', { index: 0 });
      return end('tool_use');
    }
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Drafted.' } });
    ev('content_block_stop', { index: 0 });
    end('end_turn');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${mock.address().port}`;

async function start(port, env) {
  const child = spawn('node', ['server.js'], { cwd: here, env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: base, GITHUB_API_URL: base, ...env } });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 8000);
    child.stdout.on('data', (d) => { if (String(d).includes('Edith running')) { clearTimeout(t); resolve(); } });
    child.on('exit', (c) => reject(new Error('server exited early: ' + c)));
  });
  return child;
}
const JSONH = { 'Content-Type': 'application/json' };
async function chat(port, content, { cookie = '', repo } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: 'POST', headers: { ...JSONH, Cookie: cookie }, body: JSON.stringify({ messages: [{ role: 'user', content }], repo, web: false }) });
  assert.equal(r.status, 200);
  return (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ e: /event: (.*)/.exec(b)[1], d: JSON.parse(/data: (.*)/.exec(b)[1]) }));
}
const approve = (port, prop, extra = {}, cookie = '') =>
  fetch(`http://127.0.0.1:${port}/api/proposals/approve`, { method: 'POST', headers: { ...JSONH, Cookie: cookie }, body: JSON.stringify({ payload: prop.payload, sig: prop.sig, ...extra }) });
const proposalOf = (ev) => ev.find((x) => x.e === 'proposal')?.d;
const lastToolResult = () => anth.at(-1).messages.at(-1).content[0];

let passed = 0;
const ok = (n) => { passed++; console.log('ok  -', n); };
const kids = [];
const exists = (f) => fs.stat(f).then(() => true, () => false);

try {
  // ================= LOCAL MODE =================
  const L = 3961;
  kids.push(await start(L, { PROJECT_DIR: proj }));

  let ev = await chat(L, 'p-create');
  let prop = proposalOf(ev);
  assert.ok(prop && prop.canApply && prop.mode === 'local');
  assert.match(prop.files[0].patch, /\+hello world/);
  assert.match(lastToolResult().content ?? JSON.stringify(anth.at(-1).messages.at(-1)), /NOTHING has been changed/);
  assert.equal(await exists(path.join(proj, 'notes/new.txt')), false);
  ok('a proposal shows the diff and changes nothing');

  const forged = await approve(L, { ...prop, payload: prop.payload.replace('hello world', 'rm -rf') });
  assert.equal(forged.status, 400); assert.match((await forged.json()).error, /not issued by Edith|changed/);
  const badSig = await approve(L, { ...prop, sig: 'x'.repeat(prop.sig.length) });
  assert.equal(badSig.status, 400);
  assert.equal(await exists(path.join(proj, 'notes/new.txt')), false);
  ok('tampered or forged proposals are refused');

  const good = await approve(L, prop);
  assert.equal(good.status, 200);
  assert.equal(await fs.readFile(path.join(proj, 'notes/new.txt'), 'utf8'), 'hello world\n');
  const again = await approve(L, prop);
  assert.equal(again.status, 400);
  ok('Approve writes exactly the proposed content, and it cannot be applied twice');

  ev = await chat(L, 'p-update'); prop = proposalOf(ev);
  await fs.writeFile(path.join(proj, 'hello.txt'), 'edited by someone else\n');
  const stale = await approve(L, prop);
  assert.equal(stale.status, 400); assert.match((await stale.json()).error, /changed since/);
  assert.equal(await fs.readFile(path.join(proj, 'hello.txt'), 'utf8'), 'edited by someone else\n');
  ok('refuses to overwrite a file that changed after the proposal');

  for (const [key, why] of [['p-env', /secret/i], ['p-wf', /workflow/i], ['p-esc', /invalid path/i], ['p-link', /outside/i]]) {
    ev = await chat(L, key);
    assert.equal(proposalOf(ev), undefined, key);
    const r = lastToolResult();
    assert.equal(r.is_error, true); assert.match(r.content, why);
  }
  assert.equal(await exists(path.join(outside, 'x.txt')), false);
  assert.equal(await exists(path.join(tmp, 'escape.txt')), false);
  ok('.env, CI workflows, ../ escapes and symlink escapes cannot even be proposed');

  ev = await chat(L, 'p-auth'); prop = proposalOf(ev);
  assert.equal(prop.files[0].sensitive, true);
  ok('changes to security or Edith\'s own files are flagged');

  // ================= HOSTED MODE (GitHub pull request) =================
  const H = 3962, U = `http://127.0.0.1:${H}`;
  const hostedEnv = { EDITH_MODE: 'cloud', APP_PASSWORD: 'correct horse battery', GITHUB_TOKEN: 'gh-read', GITHUB_REPOS: 'me/app', PROJECT_DIR: '' };
  kids.push(await start(H, { ...hostedEnv, GITHUB_WRITE_TOKEN: 'gh-write', GITHUB_WRITE_REPOS: 'me/app' }));
  const cookie = (await fetch(`${U}/api/login`, { method: 'POST', headers: JSONH, body: JSON.stringify({ password: 'correct horse battery' }) })).headers.get('set-cookie').split(';')[0];

  ev = await chat(H, 'p-gh', { cookie, repo: 'me/app' }); prop = proposalOf(ev);
  assert.ok(prop && prop.mode === 'github' && prop.canApply);
  assert.match(prop.files[0].patch, /-console\.log\("old"\)/); assert.match(prop.files[0].patch, /\+console\.log\("new"\)/);
  assert.equal(gh.posts.length, 0);
  ok('hosted: proposal shows the real diff against GitHub and writes nothing');

  assert.equal((await approve(H, prop)).status, 401);
  ok('hosted: approving needs the login');

  const resp = await approve(H, prop, {}, cookie);
  assert.equal(resp.status, 200);
  const out = await resp.json();
  assert.equal(out.kind, 'pull_request'); assert.equal(out.number, 7);
  const treePost = gh.posts.find((c) => c.path.endsWith('/git/trees'));
  assert.equal(treePost.body.base_tree, 'tree1');
  assert.equal(treePost.body.tree[0].content, 'console.log("new")\n');
  const refPost = gh.posts.find((c) => c.path.endsWith('/git/refs'));
  assert.match(refPost.body.ref, /^refs\/heads\/edith\/fix-app-/); assert.notEqual(refPost.body.ref, 'refs/heads/main');
  const prPost = gh.posts.find((c) => c.path.endsWith('/pulls'));
  assert.equal(prPost.body.base, 'main'); assert.match(prPost.body.head, /^edith\/fix-app-/);
  assert.deepEqual(gh.other, [], 'nothing but POSTs, so the default branch is never updated');
  ok('hosted: Approve opens a pull request from a NEW branch and never touches main');

  const dup = await approve(H, prop, {}, cookie);
  assert.equal(dup.status, 400); assert.match((await dup.json()).error, /already applied/);
  ok('hosted: approving twice does not create a second pull request');

  gh.refCreated = false; gh.posts.length = 0; gh.drift = true;
  ev = await chat(H, 'p-gh', { cookie, repo: 'me/app' }); prop = proposalOf(ev);
  const drift = await approve(H, prop, {}, cookie);
  assert.equal(drift.status, 400); assert.match((await drift.json()).error, /changed on GitHub/);
  assert.equal(gh.posts.length, 0);
  gh.drift = false;
  ok('hosted: refuses if the file changed on GitHub after the proposal');

  kids.at(-1).kill();
  const H2 = 3963;
  kids.push(await start(H2, hostedEnv)); // no write token
  const c2 = (await fetch(`http://127.0.0.1:${H2}/api/login`, { method: 'POST', headers: JSONH, body: JSON.stringify({ password: 'correct horse battery' }) })).headers.get('set-cookie').split(';')[0];
  ev = await chat(H2, 'p-gh', { cookie: c2, repo: 'me/app' }); prop = proposalOf(ev);
  assert.equal(prop.canApply, false); assert.match(prop.applyNote, /GITHUB_WRITE_TOKEN/);
  const noWrite = await approve(H2, prop, {}, c2);
  assert.equal(noWrite.status, 400);
  ok('hosted: without a write token Edith can draft but nothing can be applied');
} finally {
  kids.forEach((k) => k.kill());
  mock.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
console.log(`\nAll ${passed} checks passed.`);
