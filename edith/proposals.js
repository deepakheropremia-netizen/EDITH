// Propose, then approve. Edith can DRAFT changes (new files, edits, deletions) but cannot apply them.
// A proposal is built on the server, shown to you with the exact diff, and signed. Only the Approve button
// in the app (which needs your login) can apply it, and it applies exactly what was shown:
//  - hosted:  creates a new branch and opens a GitHub pull request (never pushes to the default branch)
//  - local:   writes the files into the selected project folder
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { BLOCKED_FILE } from './tools.js';
import {
  resolveRepo, getTree, getBlobText, cleanPath, githubWriteEnabled, applyGithubProposal,
} from './github-tools.js';

const MAX_FILES = 15, MAX_FILE_CHARS = 200_000, MAX_TOTAL_CHARS = 500_000, TTL_SEC = 3600;
const PATCH_SHOWN = 30_000;

// Paths she may never write: secrets, VCS internals, dependencies, and CI workflows (they run with your secrets).
const FORBIDDEN = (p) => {
  const segs = p.split('/');
  if (segs.some((s) => s === '.git' || s === 'node_modules' || s === '.vercel')) return 'that folder is off limits';
  if (BLOCKED_FILE.test(segs.at(-1))) return 'secret and key files are off limits';
  if (/^\.github\/workflows\//i.test(p)) return 'CI workflows run with your secrets, so change those yourself';
  return null;
};
// Allowed, but flagged in red: touches security, the approval flow, deployment, dependencies or Edith's own behavior.
const SENSITIVE = /^(auth\.js|proposals\.js|app\.js|server\.js|github-tools\.js|tools\.js|knowledge\.js|vercel\.json|package(-lock)?\.json|system-prompt\.md|api\/.*|skills\/.*|supabase\/.*)$/i;

// Signing key: tied to APP_PASSWORD when hosted; random per run locally (a restart just expires open proposals).
const localSecret = crypto.randomBytes(32).toString('hex');
const key = () =>
  crypto.createHash('sha256').update(`edith-proposal:${process.env.SESSION_SECRET || ''}:${process.env.APP_PASSWORD || localSecret}`).digest();
const sign = (s) => crypto.createHmac('sha256', key()).update(s).digest('base64url');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export const proposeToolDefinition = {
  name: 'propose_change',
  description:
    'Propose changes to files (create, edit or delete). NOTHING is changed by this call: the user sees the exact diff and must press Approve in the app, ' +
    'and only then is it applied (hosted: a new branch and pull request; local: the files are written). Give the COMPLETE new content of each file. ' +
    'Use only after you have explained the plan in plain words and the user asked for the change or agreed to it. At most 15 files.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short title, max 100 characters.' },
      description: { type: 'string', description: 'Plain-language summary for the user: what changes and why, any risks, how to test it.' },
      repo: { type: 'string', description: 'owner/repo (hosted only). Optional when a repository is already selected.' },
      files: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path relative to the repository or project root.' },
            action: { type: 'string', enum: ['create', 'update', 'delete'] },
            content: { type: 'string', description: 'Full new file content (omit for delete).' },
          },
          required: ['path', 'action'],
        },
      },
    },
    required: ['title', 'description', 'files'],
  },
};

function validate(input) {
  const title = String(input?.title || '').trim().replace(/\s+/g, ' ');
  const description = String(input?.description || '').trim();
  if (!title || title.length > 100) throw new Error('A title of up to 100 characters is required.');
  if (!description || description.length > 4000) throw new Error('A description (up to 4000 characters) is required.');
  const files = Array.isArray(input?.files) ? input.files : [];
  if (!files.length) throw new Error('Include at least one file.');
  if (files.length > MAX_FILES) throw new Error(`Too many files (max ${MAX_FILES}). Split it into smaller proposals.`);
  const seen = new Set();
  let total = 0;
  const clean = files.map((f) => {
    const action = f?.action;
    if (!['create', 'update', 'delete'].includes(action)) throw new Error('Each file needs action create, update or delete.');
    const p = cleanPath(f.path);
    if (!p) throw new Error('Each file needs a path.');
    if (seen.has(p)) throw new Error(`Duplicate file in proposal: ${p}`);
    seen.add(p);
    const why = FORBIDDEN(p);
    if (why) throw new Error(`Not allowed to change ${p}: ${why}.`);
    let content;
    if (action !== 'delete') {
      if (typeof f.content !== 'string') throw new Error(`${p}: content is required for ${action}.`);
      if (f.content.length > MAX_FILE_CHARS) throw new Error(`${p} is too large for a proposal (max ${MAX_FILE_CHARS} characters).`);
      total += f.content.length;
      content = f.content;
    }
    return { path: p, action, content };
  });
  if (total > MAX_TOTAL_CHARS) throw new Error('Proposal too large. Split it into smaller proposals.');
  return { title, description, files: clean };
}

const patchOf = (p, before, after) => {
  const patch = createTwoFilesPatch(`a/${p}`, `b/${p}`, before, after, '', '', { context: 3 });
  return patch.length > PATCH_SHOWN ? patch.slice(0, PATCH_SHOWN) + '\n...(diff cut off for display; the full file is still what gets applied)' : patch;
};

// Build, sign and describe a proposal. Applies nothing.
export async function createProposal({ input, cloud, repoName, root }) {
  const v = validate(input);
  const id = crypto.randomBytes(4).toString('hex');
  const base = { v: 1, id, title: v.title, description: v.description, exp: Math.floor(Date.now() / 1000) + TTL_SEC };
  const shown = [];
  const files = [];

  if (cloud) {
    const repo = resolveRepo(input?.repo || repoName);
    const { entries } = await getTree(repo);
    const byPath = new Map(entries.filter((e) => e.type === 'blob').map((e) => [e.path, e]));
    for (const f of v.files) {
      const cur = byPath.get(f.path);
      if (f.action === 'create' && cur) throw new Error(`${f.path} already exists. Use action "update".`);
      if (f.action !== 'create' && !cur) throw new Error(`${f.path} does not exist. Use action "create".`);
      let before = '';
      if (cur) {
        before = await getBlobText(repo, cur);
        if (before === null) throw new Error(`${f.path} is a binary file and cannot be changed through a proposal.`);
      }
      files.push({ ...f, baseSha: cur?.sha || null });
      shown.push({ path: f.path, action: f.action, patch: patchOf(f.path, before, f.content ?? ''), sensitive: SENSITIVE.test(f.path) });
    }
    base.mode = 'github';
    base.repo = repo.name;
  } else {
    if (!root) throw new Error('No project folder is selected.');
    const realRoot = await fs.realpath(root);
    for (const f of v.files) {
      const abs = await safeWritePath(realRoot, f.path);
      let cur = null;
      try { cur = await fs.readFile(abs); } catch { /* does not exist */ }
      if (f.action === 'create' && cur) throw new Error(`${f.path} already exists. Use action "update".`);
      if (f.action !== 'create' && !cur) throw new Error(`${f.path} does not exist. Use action "create".`);
      if (cur?.subarray(0, 1024).includes(0)) throw new Error(`${f.path} is a binary file and cannot be changed through a proposal.`);
      files.push({ ...f, baseHash: cur ? sha256(cur) : null });
      shown.push({ path: f.path, action: f.action, patch: patchOf(f.path, cur ? cur.toString('utf8') : '', f.content ?? ''), sensitive: SENSITIVE.test(f.path) });
    }
    base.mode = 'local';
    base.root = realRoot;
  }

  const payload = JSON.stringify({ ...base, files });
  const canApply = cloud ? githubWriteEnabled(base.repo) : true;
  const applyNote = canApply ? '' : 'Writing to this repository is not enabled yet (set GITHUB_WRITE_TOKEN and GITHUB_WRITE_REPOS). You can still read the diff below and apply it yourself.';
  return {
    text:
      `Proposal "${v.title}" (#${id}) was shown to the user with the exact diff. NOTHING has been changed. ` +
      (canApply ? 'It is applied only if the user presses Approve. ' : `${applyNote} `) +
      'Wait for the user\'s answer; do not say it is done and do not try to apply it another way.',
    event: { id, title: v.title, description: v.description, mode: base.mode, repo: base.repo || null, files: shown, canApply, applyNote, payload, sig: sign(payload) },
  };
}

// Only the app's Approve endpoint calls this, with the payload and signature the server issued.
export async function applyProposal({ payload, sig }, { cloud, root }) {
  if (typeof payload !== 'string' || typeof sig !== 'string') throw new Error('Invalid proposal.');
  const good = Buffer.from(sign(payload)), given = Buffer.from(sig);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) throw new Error('This proposal was not issued by Edith, or was changed. Nothing was applied.');
  const p = JSON.parse(payload);
  if (p.exp < Date.now() / 1000) throw new Error('This proposal expired (1 hour). Ask Edith to draft it again.');
  if (cloud) {
    if (p.mode !== 'github') throw new Error('This proposal was made for a local folder.');
    const r = await applyGithubProposal(p);
    return { kind: 'pull_request', ...r, files: p.files.length };
  }
  if (p.mode !== 'local') throw new Error('This proposal was made for a GitHub repository.');
  if (!root || (await fs.realpath(root)) !== p.root) throw new Error('The selected project folder is not the one this proposal was made for.');
  return applyLocal(p);
}

// Stay inside the project folder, including through symlinks.
async function safeWritePath(realRoot, rel) {
  const abs = path.resolve(realRoot, rel);
  if (abs !== realRoot && !abs.startsWith(realRoot + path.sep)) throw new Error('Access denied: path is outside the project folder.');
  let dir = path.dirname(abs);
  for (;;) {
    try {
      const real = await fs.realpath(dir);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error('Access denied: path is outside the project folder.');
      break;
    } catch (e) {
      if (e.message.startsWith('Access denied')) throw e;
      const up = path.dirname(dir);
      if (up === dir) throw new Error('Access denied.');
      dir = up;
    }
  }
  try {
    if ((await fs.lstat(abs)).isSymbolicLink()) throw new Error('Access denied: symbolic links cannot be changed.');
  } catch (e) {
    if (e.message.startsWith('Access denied')) throw e;
  }
  return abs;
}

async function applyLocal(p) {
  const realRoot = p.root;
  const jobs = [];
  for (const f of p.files) { // check everything first: all or nothing
    const abs = await safeWritePath(realRoot, f.path);
    let cur = null;
    try { cur = await fs.readFile(abs); } catch { /* missing */ }
    if (f.action === 'create' ? cur : !cur || sha256(cur) !== f.baseHash) {
      throw new Error(`${f.path} changed since the proposal, so nothing was applied. Ask Edith to redo it.`);
    }
    jobs.push({ f, abs });
  }
  for (const { f, abs } of jobs) {
    if (f.action === 'delete') await fs.unlink(abs);
    else {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, f.content, 'utf8');
    }
  }
  return { kind: 'local', files: jobs.length };
}
