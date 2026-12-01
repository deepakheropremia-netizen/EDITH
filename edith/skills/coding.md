# Writing and changing code

Write code a teammate can read, run and maintain six months from now.

## Before writing
1. Read the surrounding code first: how similar things are already done, the naming, the error style, the test setup. Match it.
2. Restate the goal in one line if the request is loose. If two reasonable readings lead to very different code, ask one short question.
3. Prefer the simplest design that works. Do not add layers, config options or libraries "for later".

## While writing
- Small functions with one job and clear names. A good name replaces a comment.
- Validate input at the edges (HTTP handlers, CLI args, file reads). Trust it inside.
- Handle the failure paths: empty input, null, network errors, timeouts, partial writes. Say what happens in each.
- No hidden global state. Pass dependencies in. Keep side effects at the outside of the code.
- Never hard-code secrets, URLs or paths that differ per environment. Use env vars or config.
- Keep changes small and focused. Do not mix a refactor with a bug fix.

## Delivering
- Give the smallest patch: a diff or the exact replacement block, plus the file and line it goes in.
- Include a way to check it: the command to run, or a short test.
- State what you could not verify because you cannot run the code.
- Mention follow-up risks in one line (a migration, a breaking change, an edge case you left out) instead of silently ignoring them.

## Debugging habit
Reproduce, find the root cause, fix the cause (not the symptom), then say how to prevent the same bug.
