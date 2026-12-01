// Run with: npm test
// Checks that the file tools work and cannot escape the project folder or leak secrets.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { runTool } from './tools.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codebot-test-'));
const proj = path.join(tmp, 'proj');
const outside = path.join(tmp, 'outside.txt');
await fs.mkdir(path.join(proj, 'src'), { recursive: true });
await fs.mkdir(path.join(proj, 'node_modules', 'x'), { recursive: true });
await fs.writeFile(path.join(proj, 'src', 'app.js'), 'const a = 1;\nfunction hello() {\n  return "hi";\n}\n');
await fs.writeFile(path.join(proj, '.env'), 'SECRET=abc123\n');
await fs.writeFile(path.join(proj, 'node_modules', 'x', 'i.js'), 'hello');
await fs.writeFile(outside, 'top secret outside file');
await fs.symlink(outside, path.join(proj, 'link.txt'));

let passed = 0;
const ok = (name) => { passed++; console.log('ok  -', name); };
const rejects = async (name, fn, re) => {
  await assert.rejects(fn, re);
  ok(name);
};

const list = await runTool('list_files', {}, proj);
assert.match(list, /src\/app\.js/);
assert.doesNotMatch(list, /node_modules/);
assert.doesNotMatch(list, /\.env/);
ok('list_files shows source, hides node_modules and .env');

const read = await runTool('read_file', { path: 'src/app.js' }, proj);
assert.match(read, /\s+2\s+function hello/);
ok('read_file returns numbered lines');

const range = await runTool('read_file', { path: 'src/app.js', start_line: 2, end_line: 3 }, proj);
assert.match(range, /return "hi"/);
assert.doesNotMatch(range, /const a/);
ok('read_file honors line range');

const found = await runTool('search_code', { query: 'hello' }, proj);
assert.match(found, /src\/app\.js:2/);
assert.doesNotMatch(found, /node_modules/);
ok('search_code finds matches and skips node_modules');

await rejects('blocks .env', () => runTool('read_file', { path: '.env' }, proj), /Access denied/);
await rejects('blocks ../ escape', () => runTool('read_file', { path: '../outside.txt' }, proj), /outside the project/);
await rejects('blocks symlink escape', () => runTool('read_file', { path: 'link.txt' }, proj), /outside the project/);
await rejects('requires a project', () => runTool('list_files', {}, null), /No project selected/);

const secretSearch = await runTool('search_code', { query: 'SECRET|top secret' }, proj);
assert.equal(secretSearch, 'No matches.');
ok('search never surfaces secrets or outside files');

await fs.rm(tmp, { recursive: true, force: true });
console.log(`\nAll ${passed} checks passed.`);
