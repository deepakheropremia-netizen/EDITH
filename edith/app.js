import 'dotenv/config';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolDefinitions, runTool } from './tools.js';
import {
  lessonToolDefinition, saveLesson, listLessons, deleteLesson, loadKnowledgeForPrompt, lessonsEnabled,
} from './knowledge.js';
import { installAuth } from './auth.js';
import { createProposal, applyProposal, proposeToolDefinition } from './proposals.js';
import { githubConfigured, githubRepos, githubToolDefinitions, runGithubTool, resolveRepo } from './github-tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PORT = Number(process.env.PORT) || 3000;
// Cloud mode (Vercel): password login, code comes from GitHub repos, no folder on a computer.
export const CLOUD = process.env.EDITH_MODE === 'cloud' || Boolean(process.env.VERCEL);
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const MAX_STEPS = 14; // max model rounds per question

// Internet access: on by default, can be switched off in the UI or with WEB_ACCESS=off.
// WEB_ALLOWED_DOMAINS=react.dev,developer.mozilla.org restricts search and fetch to those sites.
const WEB_DEFAULT = (process.env.WEB_ACCESS ?? 'on').toLowerCase() !== 'off';
const WEB_DOMAINS = (process.env.WEB_ALLOWED_DOMAINS || '').split(',').map((s) => s.trim()).filter(Boolean);

let projectRoot = !CLOUD && process.env.PROJECT_DIR ? path.resolve(process.env.PROJECT_DIR) : null;

// Two routes to a model:
//  - gateway: OmniRoute (set OMNIROUTE_URL, e.g. http://localhost:20128). Used first when configured.
//  - direct:  Anthropic's API (ANTHROPIC_API_KEY). Used when no gateway is set, or as the fallback.
const GATEWAY_URL = (process.env.OMNIROUTE_URL || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
const GATEWAY_MODEL = process.env.OMNIROUTE_MODEL || MODEL;
// Anthropic's web_search/web_fetch run on Anthropic's servers, so other providers can't run them.
const GATEWAY_WEB = (process.env.OMNIROUTE_WEB_TOOLS || 'off').toLowerCase() === 'on';
const HAS_DIRECT_KEY = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
// Fall back to direct Claude if the gateway is down or errors (default on, needs ANTHROPIC_API_KEY).
const FALLBACK = (process.env.OMNIROUTE_FALLBACK ?? 'on').toLowerCase() !== 'off' && HAS_DIRECT_KEY;

const clients = {};
function getClient(route) {
  if (route === 'gateway') {
    // maxRetries 0: fail fast so the fallback can take over.
    return (clients.gateway ??= new Anthropic({
      baseURL: GATEWAY_URL,
      apiKey: process.env.OMNIROUTE_API_KEY || 'omniroute',
      authToken: null,
      maxRetries: 0,
    }));
  }
  return (clients.direct ??= new Anthropic()); // reads ANTHROPIC_API_KEY
}
const routesToTry = () => (GATEWAY_URL ? (FALLBACK ? ['gateway', 'direct'] : ['gateway']) : ['direct']);
const modelFor = (route) => (route === 'gateway' ? GATEWAY_MODEL : MODEL);
// Gateway/network trouble worth retrying on the direct route (not bad requests).
const isGatewayFailure = (e) => !e?.status || e.status === 401 || e.status === 404 || e.status === 429 || e.status >= 500;

// Tool list for a route. Web tools are Anthropic-only, so they are skipped on the gateway unless forced on.
function toolsFor(route, useWeb, codeTools) {
  const web = useWeb && (route === 'direct' || GATEWAY_WEB);
  return [...codeTools, ...(lessonsEnabled() ? [lessonToolDefinition] : []), ...(web ? webTools() : [])];
}

function webTools() {
  const extra = WEB_DOMAINS.length ? { allowed_domains: WEB_DOMAINS } : {};
  return [
    { type: 'web_search_20250305', name: 'web_search', max_uses: 5, ...extra },
    { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 5, ...extra },
  ];
}

// System prompt = system-prompt.md + every skills/*.md + saved lessons + today's date.
// Rebuilt on every question, so new skills and lessons apply immediately.
async function buildSystemPrompt(repoName) {
  const base = await fs.readFile(path.join(__dirname, 'system-prompt.md'), 'utf8');
  let skills = '';
  try {
    const dir = path.join(__dirname, 'skills');
    for (const f of (await fs.readdir(dir)).filter((x) => x.endsWith('.md')).sort()) {
      skills += `\n\n<skill name="${f.replace('.md', '')}">\n${await fs.readFile(path.join(dir, f), 'utf8')}\n</skill>`;
    }
  } catch {
    /* no skills folder is fine */
  }
  const ctx = CLOUD
    ? (repoName
      ? `\n\nCurrent repository (read-only, from GitHub, default branch): ${repoName}. You cannot edit it or run code; give changes as patches.`
      : '\n\nNo repository is selected. You can still answer general coding questions.')
    : projectRoot
      ? `\n\nCurrent project folder: ${path.basename(projectRoot)}`
      : '\n\nNo project is selected yet. You can still answer general coding questions.';
  const today = `\n\nToday's date: ${new Date().toISOString().slice(0, 10)}`;
  return base + skills + (await loadKnowledgeForPrompt()) + ctx + today;
}

const STATUS = {
  web_search: 'Searching the web…',
  web_fetch: 'Reading a web page…',
  list_files: 'Looking through the project…',
  read_file: 'Reading a file…',
  search_code: 'Searching the code…',
  save_lesson: 'Saving a lesson…',
  propose_change: 'Drafting a proposal…',
};

function collectSources(content, into) {
  for (const b of content) {
    if (b.type === 'text' && Array.isArray(b.citations)) {
      for (const c of b.citations) if (c?.url) into.set(c.url, c.title || c.url);
    }
    if (b.type === 'web_fetch_tool_result' && b.content?.url) into.set(b.content.url, b.content.title || b.content.url);
  }
}

function friendlyError(e, usedWeb) {
  const msg = String(e?.message || e);
  if (GATEWAY_URL && (!e?.status || e.status === 404)) {
    return `Cannot reach OmniRoute at ${GATEWAY_URL} (${msg}). Start it with "omniroute", check OMNIROUTE_URL, or unset OMNIROUTE_URL to talk to Claude directly.`;
  }
  if (GATEWAY_URL && e?.status === 401) {
    return 'OmniRoute rejected the key. Check OMNIROUTE_API_KEY in .env.';
  }
  if (e?.status === 401 || /api[_ ]key|authentication method/i.test(msg)) {
    return 'Missing or invalid ANTHROPIC_API_KEY. Copy .env.example to .env and add your key.';
  }
  if (usedWeb && /web[_ ]?(search|fetch)|not enabled/i.test(msg)) {
    return `The API rejected the internet tools (${msg}). Turn the Internet switch off, or enable web search in your Anthropic Console settings.`;
  }
  return msg;
}

export const app = express();

// Only answer requests addressed to localhost (blocks DNS-rebinding tricks from other websites).
if (!CLOUD) {
  app.use((req, res, next) => {
    const host = (req.headers.host || '').split(':')[0];
    if (host !== 'localhost' && host !== '127.0.0.1') return res.status(403).send('Forbidden');
    next();
  });
}
app.use(express.json({ limit: '3mb' })); // proposals carry full file contents
if (CLOUD) installAuth(app); // password login; everything except the login page needs it
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/project', (_req, res) => res.json({
  cloud: CLOUD,
  path: projectRoot,
  repos: CLOUD && githubConfigured() ? githubRepos().map((r) => r.name) : [],
  lessons: lessonsEnabled(),
  model: GATEWAY_URL ? `${GATEWAY_MODEL} via OmniRoute` : MODEL,
  web: WEB_DEFAULT,
  webDomains: WEB_DOMAINS,
}));

app.post('/api/project', async (req, res) => {
  if (CLOUD) return res.status(400).json({ error: 'Pick a repository from the list instead.' });
  try {
    const p = path.resolve(String(req.body.path || ''));
    const stat = await fs.stat(p);
    if (!stat.isDirectory()) throw new Error('Not a folder');
    projectRoot = p;
    res.json({ path: projectRoot });
  } catch (e) {
    res.status(400).json({ error: `Cannot use that folder: ${e.message}` });
  }
});

app.get('/api/lessons', async (_req, res) => {
  try {
    res.json(await listLessons());
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.delete('/api/lessons/:name', async (req, res) => {
  try {
    await deleteLesson(req.params.name);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// The ONLY way a change gets applied: the user presses Approve. Needs the login cookie when hosted.
app.post('/api/proposals/approve', async (req, res) => {
  try {
    const result = await applyProposal(
      { payload: req.body?.payload, sig: req.body?.sig },
      { cloud: CLOUD, root: projectRoot },
    );
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Streams the answer as server-sent events: status, text, tool, lesson, sources, error, done.
app.post('/api/chat', async (req, res) => {
  const history = Array.isArray(req.body.messages) ? req.body.messages : [];
  const convo = history
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content }));
  if (!convo.length || convo.at(-1).role !== 'user') {
    return res.status(400).json({ error: 'Send at least one user message.' });
  }
  const useWeb = typeof req.body.web === 'boolean' ? req.body.web : WEB_DEFAULT;
  let repoName = null;
  if (CLOUD && githubConfigured()) {
    try {
      repoName = resolveRepo(req.body.repo || undefined).name;
    } catch (e) {
      if (req.body.repo) return res.status(400).json({ error: e.message }); // an unknown repo is refused
    }
  }
  const readTools = CLOUD ? (repoName ? githubToolDefinitions : []) : (projectRoot ? toolDefinitions : []);
  const codeTools = readTools.length ? [...readTools, proposeToolDefinition] : [];

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  let aborted = false;
  let current = null;
  res.on('close', () => {
    aborted = true;
    current?.abort();
  });

  try {
    const system = await buildSystemPrompt(repoName);
    const sources = new Map();
    let emitted = false;
    let finished = false;

    for (let step = 0; step < MAX_STEPS && !aborted && !finished; step++) {
      let resp = null;
      let lastErr = null;
      const routes = routesToTry();
      for (let i = 0; i < routes.length && !resp; i++) {
        const route = routes[i];
        let sentThisAttempt = false;
        try {
          const stream = getClient(route).messages.stream({
            model: modelFor(route),
            max_tokens: 8192,
            system,
            tools: toolsFor(route, useWeb, codeTools),
            messages: convo,
          });
          current = stream;
          stream.on('streamEvent', (ev) => {
            if (ev.type !== 'content_block_start') return;
            const b = ev.content_block;
            if (b.type === 'text' && emitted) send('text', { delta: '\n\n' });
            else if (b.type === 'server_tool_use' || b.type === 'tool_use') {
              send('status', { message: STATUS[b.name] || 'Working…' });
            }
            sentThisAttempt = true;
          });
          stream.on('text', (delta) => {
            emitted = true;
            sentThisAttempt = true;
            send('text', { delta });
          });
          resp = await stream.finalMessage();
        } catch (e) {
          lastErr = e;
          current = null;
          // Only fall back if nothing from this attempt reached the user yet.
          const canFallBack = route === 'gateway' && i < routes.length - 1 && !sentThisAttempt && !aborted && isGatewayFailure(e);
          if (!canFallBack) throw e;
          send('status', { message: 'OmniRoute unavailable, using Claude directly…' });
        }
      }
      if (!resp) throw lastErr;
      current = null;
      convo.push({ role: 'assistant', content: resp.content });
      collectSources(resp.content, sources);
      for (const b of resp.content) {
        if (b.type === 'server_tool_use' || b.type === 'tool_use') {
          send('tool', { name: b.name, detail: b.input?.query || b.input?.url || b.input?.path || b.input?.title || '' });
        }
      }

      if (resp.stop_reason === 'pause_turn') continue; // long web turn: send it back unchanged to continue
      if (resp.stop_reason !== 'tool_use') {
        if (resp.stop_reason === 'max_tokens') send('text', { delta: '\n\n(Answer was cut off. Ask me to continue.)' });
        finished = true;
        break;
      }

      const results = [];
      for (const block of resp.content) {
        if (block.type !== 'tool_use') continue; // server tools run on Anthropic's side
        try {
          let out;
          if (block.name === 'propose_change') {
            // Drafts only. The change is applied solely by the Approve button (POST /api/proposals/approve).
            const prop = await createProposal({ input: block.input, cloud: CLOUD, repoName, root: projectRoot });
            send('proposal', prop.event);
            out = prop.text;
          } else if (block.name === 'save_lesson') {
            out = await saveLesson(block.input);
            send('lesson', { title: String(block.input?.title || '') });
          } else {
            out = CLOUD
              ? await runGithubTool(block.name, block.input, repoName)
              : await runTool(block.name, block.input, projectRoot);
          }
          results.push({ type: 'tool_result', tool_use_id: block.id, content: out });
        } catch (e) {
          results.push({ type: 'tool_result', tool_use_id: block.id, content: e.message, is_error: true });
        }
      }
      if (!results.length) {
        finished = true;
        break;
      }
      convo.push({ role: 'user', content: results });
    }

    if (!finished && !aborted) {
      send('text', { delta: '\n\nI hit my step limit while exploring. Ask me a narrower question or point me to a specific file.' });
    }
    if (sources.size) send('sources', [...sources].map(([url, title]) => ({ url, title })));
    send('done', {});
  } catch (e) {
    if (!aborted) send('error', { message: friendlyError(e, useWeb) });
  } finally {
    res.end();
  }
});

export function describe() {
  const via = GATEWAY_URL
    ? `OmniRoute ${GATEWAY_URL}, model: ${GATEWAY_MODEL}${FALLBACK ? ', fallback: direct Claude' : ', no fallback'}`
    : `model: ${MODEL}`;
  return `${CLOUD ? 'cloud mode, ' : ''}${via}, internet: ${WEB_DEFAULT ? 'on' : 'off'}`;
}
