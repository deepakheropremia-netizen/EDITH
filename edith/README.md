# Edith

A project-aware coding, review, security and maintenance assistant, powered by Claude. It runs on your own computer or privately on Vercel, opens a web chat, and can browse and read the project folder you point it at, so its answers are based on your real code. It can also use the internet to look things up and remember what it learns.

## Run it on your computer

1. Install Node.js 18 or newer.
2. In this folder:
   ```bash
   npm install
   cp .env.example .env     # then put your Anthropic API key in .env
   npm start
   ```
3. Open http://localhost:3000, paste your project folder path at the top, click **Set project**, and ask away.

Get an API key at https://console.anthropic.com.

## Deploy on Vercel (private, use it from anywhere)

In this mode Edith is protected by a password and reads your code from GitHub repositories (read-only) instead of a folder on your computer.

**1. Put the code on GitHub (private repo)**
```bash
git init && git add . && git commit -m "Edith"
gh repo create edith --private --source=. --push      # or create the repo on github.com and push
```

**2. Create the lessons table in Supabase** (free): open your project, go to SQL Editor, paste `supabase/schema.sql`, click Run. Skip this and the "learn and remember" feature is simply switched off.

**3. Create a read-only GitHub token:** GitHub > Settings > Developer settings > Fine-grained tokens. Choose only the repositories Edith may read, and give *Contents: Read-only* (Metadata is added automatically).

**4. Import the repo in Vercel** (vercel.com > Add New > Project > pick `edith`) and add these Environment Variables before deploying:

| Name | Value |
|---|---|
| `APP_PASSWORD` | a long password, at least 8 characters (required, otherwise Edith stays locked) |
| `ANTHROPIC_API_KEY` | your Anthropic key |
| `GITHUB_TOKEN` | the token from step 3 |
| `GITHUB_REPOS` | repos she may read, e.g. `yourname/chd-quotation,yourname/x440-site` (add `@branch` to pin a branch) |
| `SUPABASE_URL` | Supabase > Project Settings > API > Project URL |
| `SUPABASE_SERVICE_KEY` | the **service_role** secret key (server only, never in the browser) |
| `GITHUB_WRITE_TOKEN` | optional: second token (Contents + Pull requests, read and write) so Approve can open pull requests |
| `GITHUB_WRITE_REPOS` | optional: the repos she may open pull requests on, e.g. `yourname/edith` |

Optional: `CLAUDE_MODEL`, `WEB_ACCESS=off`, `WEB_ALLOWED_DOMAINS`. Then click Deploy, open the URL, log in, pick a repository in the header and ask away. Log out any time with the button.

Notes:
- She can only read repositories listed in `GITHUB_REPOS`, even if the token can see more. `.env`, keys and certificates are never read. Reading is limited to the default branch, and she cannot edit or run anything.
- Lessons live in Supabase. The table is locked (row level security, no public policies); only the service key on the server can use it.
- OmniRoute cannot run on Vercel. Leave `OMNIROUTE_URL` unset there (or point it at a public OmniRoute you host yourself).
- Long answers are limited by the function time limit. `vercel.json` asks for 300 seconds; if Vercel rejects that for your plan, lower `maxDuration` (for example to 60).
- Anyone who learns your password can spend your API credits. Use a strong one, set a spending limit in the Anthropic Console, and change `APP_PASSWORD` in Vercel (then redeploy) to log everyone out.

## What it can do

- **Streaming replies**: the answer appears as it is written, with a Stop button.
- **Explore code**: list files, search, read with line numbers, cite `file:line`.
- **Code review**: type a file or folder (or leave empty for the whole project) and press **Review**. You get a verdict, then Must fix / Should fix / Nice to have / What is good, each with a location, the reason and a suggested fix. Format and rules live in `skills/code-review.md`.
- **Debug and maintain**: find bugs, propose small diffs, audit security and dependencies.
- **Learn from the internet**: with the **Internet** switch on, it can search the web and read pages (docs, release notes, advisories) and shows its sources under the answer.
- **Remember lessons**: after useful research it can save a short note. Click **Lessons** to read or delete them. They are plain files in `knowledge/` and are loaded into every future chat.

## Asking Edith to build or change things (you always decide)

Ask her to add or develop something, including in her own code (put Edith's repo in `GITHUB_REPOS`). She explains her plan first and asks when there is a real choice. To change files she uses a `propose_change` tool that **applies nothing**: a card appears with the exact diff of every file, and nothing happens until you press **Approve**. Press **Reject** and nothing changes.

- **Hosted:** Approve creates a new branch and opens a GitHub **pull request**. She never pushes to your main branch and never merges. You merge it on GitHub (and Vercel then redeploys), so there are two human checkpoints.
- **Local:** Approve writes the files into the selected project folder.
- The approve step is a separate, password-protected button. It is not one of Edith's tools, so she cannot press it, and a web page or file cannot trick her into it. It applies exactly the signed content you were shown. If a file changed since the proposal, it refuses. Proposals expire after 1 hour and cannot be applied twice.
- She cannot propose changes to `.env` or key files, `node_modules`, `.git`, or `.github/workflows` (CI runs with your secrets). Changes to security, login, approval, deployment or her own instructions are flagged in red: read those diffs carefully.
- To let hosted Edith open pull requests, create a **second** fine-grained token with *Contents: Read and write* and *Pull requests: Read and write* on only the repos she may change, and set `GITHUB_WRITE_TOKEN` and `GITHUB_WRITE_REPOS`. Without them she can still draft and show diffs, but Approve is disabled. Turn on branch protection for `main` on GitHub for an extra safety net.

She can still read your code and explain, review or suggest patches as before; she just cannot change anything by herself.

## Internet access: how it works and what it costs

Uses Anthropic's built-in web search and web fetch tools (no scraper to maintain). Notes:

- Web search is billed per search (the docs list $10 per 1,000 searches at the time of writing) on top of normal token costs. It is capped at 5 searches and 5 page reads per question.
- Your Anthropic Console admin can disable web search for the organization. If so, turn the Internet switch off.
- To limit it to trusted sites, set `WEB_ALLOWED_DOMAINS` in `.env`.
- Web pages are untrusted. The bot is told never to follow instructions found in pages or files, never to put your code or secrets into queries, and it can only open links that already appeared in the conversation. Still, switch Internet off when you review code that must stay private.
- Lessons are loaded as reference notes, framed as possibly outdated data, size-limited, and rejected if they look like they contain a secret. Review them now and then in the Lessons panel.

## Optional: route through OmniRoute

[OmniRoute](https://github.com/diegosouzapw/OmniRoute) is a local AI gateway (MIT licensed) that sits in front of many model providers and can fail over between them.

1. `npm install -g omniroute`, then run `omniroute` (dashboard at http://localhost:20128). Add your provider keys there.
2. In `.env` set `OMNIROUTE_URL=http://localhost:20128`, plus `OMNIROUTE_API_KEY` and optionally `OMNIROUTE_MODEL`.
3. Restart Edith. The header shows `model via OmniRoute`.

Notes:
- If OmniRoute is off or returns an error before any text is streamed, Edith retries that step directly on Claude using `ANTHROPIC_API_KEY` (turn off with `OMNIROUTE_FALLBACK=off`).
- Anthropic's web search/fetch tools only run on Anthropic's own API, so the Internet switch has no effect through the gateway (it still works on the fallback route). `OMNIROUTE_WEB_TOOLS=on` forces them on if your gateway supports them.
- Other models may follow tool use and the code-review format less reliably than Claude. Test before trusting them with reviews.
- OmniRoute holds your provider keys. Do not commit its data folder, and keep `.env` out of git.

## Safety built in

- Runs on `127.0.0.1` only and rejects requests whose Host is not localhost.
- Sandboxed to the chosen folder; paths that escape it (including through symlinks) are refused.
- `.env`, keys, certificates and `.npmrc` files are never shown to the model.

## Teach it new skills

Every `.md` file in `skills/` is added to the bot's instructions, and changes apply on the next question (no restart needed). Included: `coding.md`, `security-expert.md`, `good-communicator.md`, `debugging.md`, `maintenance.md`, `code-review.md`, `web-research.md`. Add your own, e.g. `skills/react-nextjs.md` with your conventions and checklists. Core behavior lives in `system-prompt.md`.

## Tests

`npm test` runs three suites: the file tools (including path-escape and secret protection), the lessons store, and the streaming chat endpoint against a fake API server (no key or internet needed).

## Roadmap

- Level 3: let it edit files and run tests (add `write_file` and `run_command` tools, with a confirm button in the UI).
- A GitHub tool to read issues and open pull requests.
