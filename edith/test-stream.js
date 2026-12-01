// Run with: npm test
// End-to-end test of the streaming chat endpoint against a FAKE Anthropic server (no API key or internet needed).
// Verifies: SSE streaming, the tool loop, server-tool (web search) blocks, sources, web on/off, skills + lessons in the prompt.
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codebot-st-'));
const proj = path.join(tmp, 'proj');
await fs.mkdir(proj);
await fs.writeFile(path.join(proj, 'app.js'), 'console.log("hi")\n');
const knowledgeDir = path.join(tmp, 'knowledge');
process.env.KNOWLEDGE_DIR = knowledgeDir;
const { saveLesson } = await import('./knowledge.js');
await saveLesson({ title: 'Remembered fact', content: 'The sky is blue in v2.' });

// ---------- fake Anthropic API ----------
const seen = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = JSON.parse(body);
    seen.push(json);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const start = () => ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    const end = (stop) => { ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }); ev('message_stop', {}); res.end(); };
    const text = (i, t, extra) => {
      ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
      if (extra) ev('content_block_delta', { index: i, delta: extra });
      ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: t } });
      ev('content_block_stop', { index: i });
    };
    const firstUser = json.messages[0].content;
    const last = json.messages.at(-1);
    const isToolResultTurn = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
    start();
    if (firstUser === 'plain') {
      text(0, 'Just a plain answer.');
      return end('end_turn');
    }
    if (!isToolResultTurn) {
      text(0, 'Let me look.');
      ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'list_files', input: {} } });
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"."}' } });
      ev('content_block_stop', { index: 1 });
      return end('tool_use');
    }
    text(0, 'Checking the docs.');
    ev('content_block_start', { index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } });
    ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"express routing"}' } });
    ev('content_block_stop', { index: 1 });
    ev('content_block_start', { index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://example.com/doc', title: 'Example Doc', encrypted_content: 'abc', page_age: null }] } });
    ev('content_block_stop', { index: 2 });
    text(3, 'Use app.get for routes.', { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://example.com/doc', title: 'Example Doc', encrypted_index: 'x', cited_text: 'app.get' } });
    return end('end_turn');
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// ---------- start the real server pointed at the fake API ----------
async function startServer(port, env) {
  const child = spawn('node', ['server.js'], { cwd: here, env: { ...process.env, PORT: String(port), ...env } });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 8000);
    child.stdout.on('data', (d) => { if (String(d).includes('Edith running')) { clearTimeout(t); resolve(); } });
    child.on('exit', (c) => reject(new Error('server exited early: ' + c)));
  });
  return child;
}
const baseEnv = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockPort}`, ANTHROPIC_API_KEY: 'test-key', PROJECT_DIR: proj, KNOWLEDGE_DIR: knowledgeDir };
const server = await startServer(3921, baseEnv);

async function chat(port, content, web) {
  const r = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content }], web }),
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const events = (await r.text()).split('\n\n').filter(Boolean).map((blk) => {
    const e = /event: (.*)/.exec(blk)[1];
    const d = JSON.parse(/data: (.*)/.exec(blk)[1]);
    return { e, d };
  });
  return events;
}

let passed = 0;
const ok = (n) => { passed++; console.log('ok  -', n); };

try {
  // 1. full flow with web on: tool loop + server tool + sources
  const ev = await chat(3921, 'explain routing', true);
  const names = ev.map((x) => x.e);
  const fullText = ev.filter((x) => x.e === 'text').map((x) => x.d.delta).join('');
  assert.ok(names.includes('status'));
  assert.deepEqual(ev.filter((x) => x.e === 'tool').map((x) => x.d.name), ['list_files', 'web_search']);
  assert.equal(names.at(-1), 'done');
  assert.ok(fullText.includes('Let me look.'));
  assert.ok(fullText.includes('Use app.get for routes.'));
  assert.ok(fullText.includes('\n\n'), 'text blocks are separated by a blank line');
  ok('streams text, tool activity and finishes with done');

  const sources = ev.find((x) => x.e === 'sources');
  assert.deepEqual(sources.d, [{ url: 'https://example.com/doc', title: 'Example Doc' }]);
  ok('collects web sources from citations');

  const req1 = seen[0];
  const toolNames = req1.tools.map((t) => t.name);
  for (const n of ['list_files', 'read_file', 'search_code', 'save_lesson', 'web_search', 'web_fetch']) assert.ok(toolNames.includes(n), 'missing tool ' + n);
  assert.equal(req1.tools.find((t) => t.name === 'web_search').type, 'web_search_20250305');
  assert.equal(req1.stream, true);
  ok('request carries project tools, lesson tool and web tools, with streaming on');

  assert.match(req1.system, /<skill name="code-review">/);
  assert.match(req1.system, /<skill name="web-research">/);
  assert.match(req1.system, /Remembered fact/);
  assert.match(req1.system, /Today's date: \d{4}-\d{2}-\d{2}/);
  ok('system prompt includes skills, saved lessons and today\'s date');

  const req2 = seen[1];
  const lastMsg = req2.messages.at(-1);
  assert.equal(lastMsg.role, 'user');
  assert.match(JSON.stringify(lastMsg.content), /app\.js/);
  ok('tool result (real project listing) is sent back to the model');

  // 2. web off
  seen.length = 0;
  const ev2 = await chat(3921, 'plain', false);
  assert.equal(ev2.filter((x) => x.e === 'text').map((x) => x.d.delta).join(''), 'Just a plain answer.');
  const names2 = seen[0].tools.map((t) => t.name);
  assert.ok(!names2.includes('web_search') && !names2.includes('web_fetch'));
  assert.ok(names2.includes('save_lesson'));
  ok('internet switch off removes web tools');

  // 3. validation + host protection
  const bad = await fetch('http://127.0.0.1:3921/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [] }) });
  assert.equal(bad.status, 400);
  // fetch() ignores a custom Host header, so use a raw http request
  const evilStatus = await new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port: 3921, path: '/api/project', headers: { Host: 'evil.example.com' } }, (rs) => { rs.resume(); resolve(rs.statusCode); });
    rq.on('error', reject);
    rq.end();
  });
  assert.equal(evilStatus, 403);
  ok('rejects empty chats and non-localhost Host headers');

  // 4. missing key gives a friendly SSE error
  const server2 = await startServer(3922, { ...baseEnv, ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' });
  try {
    const ev3 = await chat(3922, 'hi', false);
    const err = ev3.find((x) => x.e === 'error');
    assert.ok(err, 'expected an error event');
    assert.match(err.d.message, /ANTHROPIC_API_KEY/);
    ok('missing API key produces a clear error event');
  } finally { server2.kill(); }

  // 5. OmniRoute gateway: calls go to the gateway with its model, and Anthropic-only web tools are left out
  const gwEnv = { ...baseEnv, OMNIROUTE_URL: `http://127.0.0.1:${mockPort}/`, OMNIROUTE_MODEL: 'omni-model', OMNIROUTE_API_KEY: 'gw-key' };
  const server3 = await startServer(3923, gwEnv);
  try {
    seen.length = 0;
    const evg = await chat(3923, 'plain', true);
    assert.equal(evg.filter((x) => x.e === 'text').map((x) => x.d.delta).join(''), 'Just a plain answer.');
    assert.equal(seen[0].model, 'omni-model');
    const gnames = seen[0].tools.map((t) => t.name);
    assert.ok(!gnames.includes('web_search') && !gnames.includes('web_fetch') && gnames.includes('save_lesson'));
    ok('gateway route uses the gateway model and drops Anthropic-only web tools');
  } finally { server3.kill(); }

  // 6. Gateway down: falls back to direct Claude (with web tools back on); fallback off gives a clear error
  const downEnv = { ...baseEnv, OMNIROUTE_URL: 'http://127.0.0.1:1', OMNIROUTE_MODEL: 'omni-model' };
  const server4 = await startServer(3924, downEnv);
  try {
    seen.length = 0;
    const evd = await chat(3924, 'plain', true);
    assert.equal(evd.filter((x) => x.e === 'text').map((x) => x.d.delta).join(''), 'Just a plain answer.');
    assert.ok(evd.some((x) => x.e === 'status' && /OmniRoute unavailable/.test(x.d.message)));
    assert.equal(seen[0].model, 'claude-sonnet-5-5');
    assert.ok(seen[0].tools.some((t) => t.name === 'web_search'));
    assert.equal(evd.at(-1).e, 'done');
    ok('gateway down: falls back to direct Claude and still answers');
  } finally { server4.kill(); }
  const server5 = await startServer(3925, { ...downEnv, OMNIROUTE_FALLBACK: 'off' });
  try {
    const eve = await chat(3925, 'plain', false);
    const er = eve.find((x) => x.e === 'error');
    assert.ok(er && /OmniRoute/.test(er.d.message));
    ok('gateway down with fallback off: clear OmniRoute error');
  } finally { server5.kill(); }
} finally {
  server.kill();
  mock.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
console.log(`\nAll ${passed} checks passed.`);
