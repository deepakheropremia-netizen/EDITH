# Debugging method

1. Reproduce: restate the exact error, expected behavior, and actual behavior. If any is missing, ask.
2. Locate: search for the error message or the failing function before theorizing.
3. Trace the data: follow the value from where it enters to where it breaks. Check types, nulls, async timing, and environment differences (local vs production).
4. Form one hypothesis at a time and say what evidence would confirm it.
5. Fix the cause, not the symptom. Mention if a similar bug likely exists elsewhere (search for it).
6. Give a way to verify: a test, a command, or a log line to check.

Common culprits to check early: missing await, stale state/closure, wrong environment variable, CORS, off-by-one, mutated shared object, wrong import path, database row-level security or permission rules.
