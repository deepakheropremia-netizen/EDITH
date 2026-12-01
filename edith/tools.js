// Read-only code tools. Everything is sandboxed to the selected project folder.
import fs from 'node:fs/promises';
import path from 'node:path';

export const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '__pycache__',
  'venv', '.venv', 'coverage', '.cache', '.turbo', 'target', '.idea', '.vscode',
]);

// Never expose secrets to the model.
export const BLOCKED_FILE = /(^\.env(\..*)?$)|(\.pem$)|(\.key$)|(^id_rsa)|(\.p12$)|(\.pfx$)|(^\.npmrc$)/i;

export const MAX_LIST = 300;
export const MAX_FILE_BYTES = 200_000;
const DEFAULT_LINES = 400;
export const MAX_MATCHES = 60;

export const toolDefinitions = [
  {
    name: 'list_files',
    description:
      'List files and folders in the project. Use first to understand the structure. ' +
      'Returns paths relative to the project root. Ignores node_modules, .git, build output.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder relative to project root. Default: root.' },
        depth: { type: 'integer', description: 'How many levels deep (1-4). Default 2.' },
      },
    },
  },
  {
    name: 'read_file',
    description:
      'Read a text file from the project. Returns numbered lines so you can cite file:line. ' +
      'Use start_line/end_line for large files.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to project root.' },
        start_line: { type: 'integer', description: '1-based first line. Default 1.' },
        end_line: { type: 'integer', description: 'Last line. Default start_line + 399.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_code',
    description:
      'Search all project text files for a string or regex. Returns file:line: text matches. ' +
      'Use to find where a function, variable, error message or config key is used.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or JavaScript regex to search for.' },
        case_sensitive: { type: 'boolean', description: 'Default false.' },
        file_extension: { type: 'string', description: 'Optional filter, e.g. ".js" or ".py".' },
      },
      required: ['query'],
    },
  },
];

async function resolveInside(root, rel = '.') {
  if (!root) throw new Error('No project selected. Ask the user to set a project folder first.');
  const realRoot = await fs.realpath(root);
  const target = path.resolve(realRoot, rel);
  let real;
  try {
    real = await fs.realpath(target);
  } catch {
    throw new Error(`Not found: ${rel}`);
  }
  const relative = path.relative(realRoot, real);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Access denied: path is outside the project folder.');
  }
  return { realRoot, real };
}

function isBlocked(name) {
  return BLOCKED_FILE.test(name);
}

async function walk(dir, realRoot, maxDepth, depth = 0, out = []) {
  if (out.length >= MAX_LIST) return out;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= MAX_LIST) break;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      out.push(path.relative(realRoot, full) + '/');
      if (depth + 1 < maxDepth) await walk(full, realRoot, maxDepth, depth + 1, out);
    } else if (e.isFile()) {
      if (isBlocked(e.name)) continue;
      out.push(path.relative(realRoot, path.join(dir, e.name)));
    }
  }
  return out;
}

async function listFiles(root, { path: rel = '.', depth = 2 }) {
  const { realRoot, real } = await resolveInside(root, rel);
  const d = Math.min(Math.max(depth, 1), 4);
  const files = await walk(real, realRoot, d);
  const note = files.length >= MAX_LIST ? `\n(truncated at ${MAX_LIST} entries; narrow the path)` : '';
  return files.join('\n') + note || '(empty)';
}

async function looksBinary(file) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fh.read(buf, 0, 1024, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

async function readFile(root, { path: rel, start_line = 1, end_line }) {
  const { real } = await resolveInside(root, rel);
  if (isBlocked(path.basename(real))) throw new Error('Access denied: this file may contain secrets.');
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new Error('Not a file. Use list_files for folders.');
  if (stat.size > MAX_FILE_BYTES * 5) throw new Error('File too large to read.');
  if (await looksBinary(real)) throw new Error('Binary file, cannot display.');
  return formatLines(await fs.readFile(real, 'utf8'), start_line, end_line);
}

// Numbered lines (so answers can cite file:line). Shared with the GitHub tools.
export function formatLines(content, start_line = 1, end_line) {
  const lines = content.split('\n');
  const start = Math.max(1, start_line);
  const end = Math.min(lines.length, end_line ?? start + DEFAULT_LINES - 1);
  let text = lines
    .slice(start - 1, end)
    .map((l, i) => `${String(start + i).padStart(5)}  ${l}`)
    .join('\n');
  if (text.length > MAX_FILE_BYTES) text = text.slice(0, MAX_FILE_BYTES) + '\n...(cut off)';
  const more = end < lines.length ? `\n(showing lines ${start}-${end} of ${lines.length})` : '';
  return text + more;
}

async function searchCode(root, { query, case_sensitive = false, file_extension }) {
  const { realRoot } = await resolveInside(root, '.');
  let re;
  try {
    re = new RegExp(query, case_sensitive ? '' : 'i');
  } catch {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), case_sensitive ? '' : 'i');
  }
  const files = (await walk(realRoot, realRoot, 12, 0, [])).filter((f) => !f.endsWith('/'));
  const matches = [];
  for (const f of files) {
    if (matches.length >= MAX_MATCHES) break;
    if (file_extension && !f.endsWith(file_extension)) continue;
    const full = path.join(realRoot, f);
    try {
      const stat = await fs.stat(full);
      if (stat.size > MAX_FILE_BYTES || (await looksBinary(full))) continue;
      const lines = (await fs.readFile(full, 'utf8')).split('\n');
      for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
        if (re.test(lines[i])) matches.push(`${f}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
    } catch {
      /* skip unreadable files */
    }
  }
  if (!matches.length) return 'No matches.';
  const note = matches.length >= MAX_MATCHES ? `\n(stopped at ${MAX_MATCHES} matches; refine the query)` : '';
  return matches.join('\n') + note;
}

export async function runTool(name, input, root) {
  switch (name) {
    case 'list_files': return listFiles(root, input);
    case 'read_file': return readFile(root, input);
    case 'search_code': return searchCode(root, input);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
