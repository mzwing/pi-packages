---
"@mzwing/pi-task-governor": patch
---

Adapt to Pi 1.12.0 and session-hub mailEvent, harden guards and subprocesses, and optimize scheduling

Raise Pi peer dependencies to ^1.12.0 and typebox peer dependency to ^1.3.27, and import mailEvent from @mzwing/pi-session-hub/api.

Dispose ModelRuntime on child session exit, keep leading @ and decode lowercase file:// URLs safely in the write guard, resolve symlinks with POSIX traversal and verify actual mutation targets via governEdit and governWrite, guard stale-lock recovery with lock.reclaim and owner tokens, run subprocesses in killable process groups with timeouts, capped stderr, and bounded post-SIGKILL stream settlement, stream diffPreview within line and byte limits, isolate persistent sign-off failures with backoff, bound overlappingTasks concurrency, apply slot caps to relaunches and new starts, and build statusText in a single pass.
