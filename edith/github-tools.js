// Read-only GitHub tools for the hosted version: same tool names as the local file tools,
// but they read allow-listed repositories through the GitHub API instead of a folder on your computer.
// Setup: GITHUB_TOKEN (fine-grained, read-only: Contents + Metadata) and GITHUB_REPOS=owner/repo,owner/repo2[@branch]
import {
  toolDefinitions, formatLines, IGNORED_DIRS, BLOCKED_FILE, MAX_FILE_BYTES, MAX_LIST, MAX_MATCHES,
} from './tools.js';

const API = () => (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(@[A-Za-z0-9_./-]+)?$/;
const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|svgz?|pdf|zip|gz|tgz|tar|7z|rar|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|ogg|webm|exe|dll|so|dylib|bin|class|jar|wasm|lock|map)$/i;
const SKIP_NAME = /^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json)$/i;
const MAX_SCAN_FILES = 200;

export function githubRepos() {
  return (process.env.GITHUB_REPOS || '')
    .split(',').map((s) => s.trim()).filter((s) => REPO_RE.test(s))
    .map((s) => { const [name, branch] = s.split('@'); return { name, branch: branch || null }; });
}
export const githubConfigured = () => Boolean(process.env.GITHUB_TOKEN) && githubRepos().length > 0;

// Only repositories on the allow-list can be read, even though the token may see more.
export function resolveRepo(requested) {
  const repos = githubRepos();
  if (!repos.length) throw new Error('No repositories configured. Set GITHUB_REPOS in the environment.');
  const want = String(requested || '').trim().toLowerCase();
  if (!want) {
    if (repos.length === 1) return repos[0];
    throw new Error(`Choose a repository. Available: ${repos.map((r) => r.name).join(', ')}`);
  }
  const found = repos.find((r) => r.name.toLowerCase() === want);
  if (!found) throw new Error(`Repository not allowed: ${String(requested).slice(0, 80)}. Available: ${repos.map((r) => r.name).join(', ')}`);
  return found;
}

async function gh(path) {
  const r = await fetch(API() + path, {
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'edith-assistant',
    },
  });
  if (r.status === 404) throw new Error('Not found on GitHub (wrong name, or the token has no access to this repository).');
  if (r.status === 401) throw new Error('GitHub rejected the token. Check GITHUB_TOKEN.');
  if (r.status === 403 || r.status === 429) throw new Error('GitHub refused the request (rate limit or missing permission). Try again shortly.');
  if (!r.ok) throw new Error(`GitHub error ${r.status}.`);
  return r.json();
}

const treeCache = new Map(); // repo -> { at, branch, entries, truncated }
async function getTree(repo) {
  const hit = treeCache.get(repo.name);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const branch = repo.branch || (await gh(`/repos/${repo.name}`)).default_branch;
  const t = await gh(`/repos/${repo.name}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  const entries = (t.tree || []).filter((e) => e.type === 'blob' || e.type === 'tree');
  const val = { at: Date.now(), branch, entries, truncated: Boolean(t.truncated) };
  treeCache.set(repo.name, val);
  return val;
}

const blobCache = new Map(); // sha -> string | null (null = binary)
async function getBlobText(repo, entry) {
  if (blobCache.has(entry.sha)) return blobCache.get(entry.sha);
  const b = await gh(`/repos/${repo.name}/git/blobs/${entry.sha}`);
  const buf = b.encoding === 'base64' ? Buffer.from(b.content || '', 'base64') : Buffer.from(b.content || '', 'utf8');
  const text = buf.subarray(0, 1024).includes(0) ? null : buf.toString('utf8');
  if (blobCache.size > 400) blobCache.clear();
  blobCache.set(entry.sha, text);
  return text;
}

function cleanPath(p = '') {
  const s = String(p).replace(/^\.?\/+/, '').replace(/\/+$/, '');
  if (s.includes('\\') || s.split('/').some((seg) => seg === '..')) throw new Error('Access denied: invalid path.');
  return s;
}
const hidden = (path) => {
  const segs = path.split('/');
  return segs.slice(0, -1).some((x) => IGNORED_DIRS.has(x)) || IGNORED_DIRS.has(segs.at(-1)) || BLOCKED_FILE.test(segs.at(-1));
};

async function listFiles(repo, { path = '', depth = 2 } = {}) {
  const { entries, truncated } = await getTree(repo);
  const base = cleanPath(path);
  const prefix = base ? base + '/' : '';
  const d = Math.min(Math.max(Number(depth) || 2, 1), 4);
  const out = [];
  for (const e of entries) {
    if (!e.path.startsWith(prefix) || hidden(e.path)) continue;
    const rel = e.path.slice(prefix.length);
    if (!rel || rel.split('/').length > d) continue;
    out.push(e.type === 'tree' ? e.path + '/' : e.path);
    if (out.length >= MAX_LIST) break;
  }
  if (!out.length) return base ? `Nothing found under ${base}` : '(empty)';
  const notes = (out.length >= MAX_LIST ? `\n(truncated at ${MAX_LIST} entries; narrow the path)` : '') +
    (truncated ? '\n(GitHub truncated this repository tree; very large repo)' : '');
  return out.join('\n') + notes;
}

async function readFile(repo, { path, start_line = 1, end_line } = {}) {
  const p = cleanPath(path);
  if (!p) throw new Error('A file path is required.');
  if (BLOCKED_FILE.test(p.split('/').at(-1))) throw new Error('Access denied: this file may contain secrets.');
  const { entries } = await getTree(repo);
  const entry = entries.find((e) => e.type === 'blob' && e.path === p);
  if (!entry) throw new Error(`Not found: ${p}`);
  if (hidden(p)) throw new Error('Access denied.');
  if ((entry.size || 0) > MAX_FILE_BYTES * 5) throw new Error('File too large to read.');
  const text = await getBlobText(repo, entry);
  if (text === null) throw new Error('Binary file, cannot display.');
  return formatLines(text, Number(start_line) || 1, end_line === undefined ? undefined : Number(end_line));
}

async function searchCode(repo, { query, case_sensitive = false, file_extension } = {}) {
  if (typeof query !== 'string' || !query) throw new Error('A query is required.');
  let re;
  try { re = new RegExp(query, case_sensitive ? '' : 'i'); }
  catch { re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), case_sensitive ? '' : 'i'); }
  const { entries } = await getTree(repo);
  const all = entries.filter((e) =>
    e.type === 'blob' && !hidden(e.path) && !SKIP_EXT.test(e.path) && !SKIP_NAME.test(e.path.split('/').at(-1)) &&
    (e.size || 0) <= MAX_FILE_BYTES && (!file_extension || e.path.endsWith(file_extension)));
  const files = all.slice(0, MAX_SCAN_FILES);
  const matches = [];
  let next = 0;
  const worker = async () => {
    while (matches.length < MAX_MATCHES) {
      const e = files[next++];
      if (!e) return;
      try {
        const text = await getBlobText(repo, e);
        if (text === null) continue;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
          if (re.test(lines[i])) matches.push(`${e.path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      } catch { /* skip unreadable file */ }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  matches.sort();
  if (!matches.length) return 'No matches.' + (all.length > files.length ? ` (scanned the first ${files.length} of ${all.length} files; narrow with file_extension)` : '');
  const notes = (matches.length >= MAX_MATCHES ? `\n(stopped at ${MAX_MATCHES} matches; refine the query)` : '') +
    (all.length > files.length ? `\n(scanned the first ${files.length} of ${all.length} files; narrow with file_extension)` : '');
  return matches.join('\n') + notes;
}

export const githubToolDefinitions = toolDefinitions.map((t) => ({
  ...t,
  description: t.description.replace(/project/gi, 'repository') + ' Reads the repository on GitHub (default branch).',
  input_schema: {
    ...t.input_schema,
    properties: {
      ...t.input_schema.properties,
      repo: { type: 'string', description: 'owner/repo. Optional when a repository is already selected.' },
    },
  },
}));

export async function runGithubTool(name, input = {}, selectedRepo) {
  const repo = resolveRepo(input.repo || selectedRepo);
  switch (name) {
    case 'list_files': return listFiles(repo, input);
    case 'read_file': return readFile(repo, input);
    case 'search_code': return searchCode(repo, input);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Writing (only after the user presses Approve in the app). Uses a SEPARATE token and allow-list,
// and never touches the default branch: it creates a new branch and opens a pull request.
// ---------------------------------------------------------------------------------------------
export { getTree, getBlobText, cleanPath };

export const githubWriteRepos = () =>
  (process.env.GITHUB_WRITE_REPOS || '').split(',').map((s) => s.trim().split('@')[0]).filter((s) => REPO_RE.test(s)).map((s) => s.toLowerCase());
export const githubWriteEnabled = (repoName) =>
  Boolean(process.env.GITHUB_WRITE_TOKEN) && githubWriteRepos().includes(String(repoName).toLowerCase());

async function ghw(method, path, body) {
  const r = await fetch(API() + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_WRITE_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'edith-assistant',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.ok) return r.json();
  let msg = '';
  try { msg = (await r.json()).message || ''; } catch { /* no body */ }
  const err = new Error(
    r.status === 401 ? 'GitHub rejected the write token. Check GITHUB_WRITE_TOKEN.'
    : r.status === 403 ? 'GitHub refused the change: the write token needs Contents and Pull requests read/write on this repository.'
    : r.status === 404 ? 'Not found on GitHub (wrong name, or the write token has no access to this repository).'
    : `GitHub rejected the change (${r.status}): ${msg.slice(0, 160)}`);
  err.status = r.status;
  throw err;
}
const refPath = (b) => b.split('/').map(encodeURIComponent).join('/');
const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'change';

// p = the signed proposal payload. Branch + commit + pull request. Refuses if files changed since the proposal.
export async function applyGithubProposal(p) {
  const repo = resolveRepo(p.repo);
  if (!githubWriteEnabled(repo.name)) throw new Error('Writing to this repository is not enabled (set GITHUB_WRITE_TOKEN and GITHUB_WRITE_REPOS).');
  const name = repo.name;
  const branch = repo.branch || (await ghw('GET', `/repos/${name}`)).default_branch;
  const head = (await ghw('GET', `/repos/${name}/git/ref/heads/${refPath(branch)}`)).object.sha;
  const baseTree = (await ghw('GET', `/repos/${name}/git/commits/${head}`)).tree.sha;
  const current = await ghw('GET', `/repos/${name}/git/trees/${baseTree}?recursive=1`);
  if (current.truncated) throw new Error('This repository is too large to verify safely. Nothing was changed.');
  const byPath = new Map((current.tree || []).filter((e) => e.type === 'blob').map((e) => [e.path, e]));

  const tree = [];
  for (const f of p.files) {
    const cur = byPath.get(f.path);
    if (f.action === 'create') {
      if (cur) throw new Error(`${f.path} now exists. It changed since the proposal, so nothing was applied. Ask Edith to redo it.`);
      tree.push({ path: f.path, mode: '100644', type: 'blob', content: f.content });
    } else {
      if (!cur || cur.sha !== f.baseSha) throw new Error(`${f.path} changed on GitHub since the proposal, so nothing was applied. Ask Edith to redo it.`);
      tree.push(f.action === 'delete'
        ? { path: f.path, mode: cur.mode, type: 'blob', sha: null }
        : { path: f.path, mode: cur.mode, type: 'blob', content: f.content });
    }
  }
  const newTree = await ghw('POST', `/repos/${name}/git/trees`, { base_tree: baseTree, tree });
  const message = `${p.title}\n\n${p.description}\n\nProposed by Edith and approved by the user in the Edith app.`;
  const commit = await ghw('POST', `/repos/${name}/git/commits`, { message, tree: newTree.sha, parents: [head] });
  const newBranch = `edith/${slug(p.title)}-${p.id}`;
  try {
    await ghw('POST', `/repos/${name}/git/refs`, { ref: `refs/heads/${newBranch}`, sha: commit.sha });
  } catch (e) {
    if (e.status === 422) throw new Error('This proposal was already applied (its branch exists). Check your pull requests.');
    throw e;
  }
  const list = p.files.map((f) => `- ${f.action}: \`${f.path}\``).join('\n');
  const pr = await ghw('POST', `/repos/${name}/pulls`, {
    title: p.title, head: newBranch, base: branch,
    body: `${p.description}\n\n**Files**\n${list}\n\n_Proposed by Edith. The user approved opening this pull request; nothing is merged until you merge it._`,
  });
  return { url: pr.html_url, number: pr.number, branch: newBranch };
}
