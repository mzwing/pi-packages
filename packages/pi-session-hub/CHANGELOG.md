# @mzwing/pi-session-hub

## 0.5.0

### Minor Changes

- [`fe5b8c6`](https://github.com/mzwing/pi-packages/commit/fe5b8c6780a7da923de77fb2f44165e9fd88c981) Thanks [@mzwing](https://github.com/mzwing)! - Adapt to Pi 1.12.0, rename mailEvent export, and tighten session file handling
  
  Raise Pi peer dependencies to ^1.12.0 and typebox peer dependency to ^1.3.27.
  
  Breaking change (0.y.z minor): rename the ./api export MAIL_EVENT to mailEvent.
  
  Validate session ids with assertValidSessionId (including Windows reserved device names), write atomic temp files with PID, UUID, and 0o600 permissions, track an incremental confirm cursor invalidated on session_tree, and walk readTranscript backwards with bounded text extraction.

### Patch Changes

- [`7d2fbf8`](https://github.com/mzwing/pi-packages/commit/7d2fbf8425f944668fb4192f41b76d90f0a6183d) Thanks [@mzwing](https://github.com/mzwing)! - Align UI mode checks, project trust gating, and project config directory lookup with Pi extension standards for RPC hosts such as Paseo

## 0.4.2

### Patch Changes

- [`581de5d`](https://github.com/mzwing/pi-packages/commit/581de5dfd4296b26d44a911d6e5f462f92aa0db9) Thanks [@mzwing](https://github.com/mzwing)! - chore: accept Pi 1.5
  
  The Pi peer range moves to `^1.5.0`, the line these packages are built and tested against. From 1.5.0 on, a saved "Do not trust" decision for a project or a parent folder also holds when the project has no `.pi/` resources or `.agents/skills` of its own, so pi-permission-auto-review leaves that project's `AGENTS.md` and `CLAUDE.md` out of the review and keeps only your global `AGENTS.md`, instead of passing them to the reviewer where a cloned repository could vouch for its own actions.
  
  Each package now includes its `CHANGELOG.md` in the published npm package, which earlier releases left out. From 1.5.0 on, Pi reads a package's changelog and, on the first fresh launch after an update such as `pi update`, shows the entries newer than your previous version under "Extension Updates". Because Pi starts tracking a package's version only once the installed release ships a changelog, it records this release without showing anything and shows the notes from the next update on.

## 0.4.1

### Patch Changes

- [`496aa20`](https://github.com/mzwing/pi-packages/commit/496aa2034b4107f408958cc1a2393646dfdf8cfb) Thanks [@mzwing](https://github.com/mzwing)! - perf(pi-session-hub): find a stopped session of another project by its file name
  
  `session_read`, `/sessions <id>` and `session_spawn` with `resume` found a session that is neither running nor in the current project by parsing every session file of every project, about 1.7 s on a machine with 1,000 sessions. They now pick the file Pi named after the id and read only its first line, a few milliseconds there.

## 0.4.0

### Minor Changes

- [`da837db`](https://github.com/mzwing/pi-packages/commit/da837db821f043aef019227f1aaaab46c5d20d36) Thanks [@mzwing](https://github.com/mzwing)! - refactor: group `src/` and `test/` into folders by responsibility
  
  Each package keeps its modules in folders by subsystem instead of side by side in one `src/`, and its tests in matching folders under `test/`. Entry points, exports and config files are unchanged.

### Patch Changes

- [`2267bf4`](https://github.com/mzwing/pi-packages/commit/2267bf483c6647ef187caba736770fb3c5b0a889) Thanks [@mzwing](https://github.com/mzwing)! - chore: accept Pi 1.4 and @gotgenes/pi-permission-system v42
  
  The Pi peer range moves to `^1.4.0`, the line these packages are built and tested against. From 1.4.0 on, resuming a session that began before pi-session-hub was installed, `session_spawn`'s `resume` included, activates the hub's tools instead of leaving them off.
  
  pi-permission-auto-review accepts `@gotgenes/pi-permission-system` v42, whose only breaking change, a limit of 1,000 entries on each of its config arrays, does not affect the reviewer.

## 0.3.1

### Patch Changes

- [`386b523`](https://github.com/mzwing/pi-packages/commit/386b523873f189bad5c8a95b2c81b7996fd3784b) Thanks [@mzwing](https://github.com/mzwing)! - chore: accept Pi 1.3 and @gotgenes/pi-permission-system v41
  
  The Pi peer range moves to `^1.3.0`, the line these packages are built and tested against. From 1.3.0 on, a session that pi-session-hub's `session_spawn` continues with `resume` keeps its active tools instead of falling back to the default ones.
  
  pi-permission-auto-review accepts `@gotgenes/pi-permission-system` v41. Where v40 downgrades the reviewer's `allow` on every `path` and `external_directory` ask to `defer`, v41 lets it stand on a bash `external_directory` ask whose paths name nothing on disk, such as the spreadsheet cell in `officecli set data.xlsx /Sheet1/B1`. The license that marks such an ask reaches the reviewer with the rest of the request.

## 0.3.0

### Minor Changes

- [`3093b7d`](https://github.com/mzwing/pi-packages/commit/3093b7df0d18854a1402278d610536d1f096c3e7) Thanks [@mzwing](https://github.com/mzwing)! - feat(pi-session-hub, pi-task-governor): give each task its own `TMPDIR`
  
  A task's executor, developers, reviewers, checks and setup commands use a temporary directory beside its workspace, which is removed with the workspace. For this, pi-session-hub's `spawnSession` takes `env`, variables set in the new session's environment over the ones it inherits.

## 0.2.2

### Patch Changes

- [`758ce8b`](https://github.com/mzwing/pi-packages/commit/758ce8b72f3734d6521bda4ee4f1bc39716aa316) Thanks [@mzwing](https://github.com/mzwing)! - fix(pi-task-governor): increase pi peer to fix a run that a message started lost the prompt text extensions add in `before_agent_start`
  
  The Pi peer range moves to `^1.2.0`.
  
  Before 1.2.0, a run that a message started lost the prompt text extensions add in `before_agent_start`, so a pi-task-governor coordinator that session-hub mail woke up worked without its role instructions.

## 0.2.1

### Patch Changes

- [`3729f3f`](https://github.com/mzwing/pi-packages/commit/3729f3fb3024d055b0e222efc706523824640d3e) Thanks [@mzwing](https://github.com/mzwing)! - fix(pi-session-hub, pi-task-governor): show session mail when it arrives, not after the user's next message
  
  Mail that does not wake its recipient, and mail waiting when a session starts, went through Pi's `nextTurn` delivery, which keeps a message out of sight until the user sends one. Such mail is now written to the session at once, or when a busy recipient's turn ends, and its model reads it in its next request. Steered mail that Pi drops when a run is stopped in the TUI is written to the session afterwards, without starting a turn.
  
  pi-task-governor's notices that do not wake the coordinator, and the task board that `/governor handoff` puts in the new session, appear the same way.

## 0.2.0

### Minor Changes

- [`6af2cc5`](https://github.com/mzwing/pi-packages/commit/6af2cc59d08ea7dcd455af6123b4a9c68df4d6f4) Thanks [@mzwing](https://github.com/mzwing)! - feat: adapt to Pi 1.1 and jj 0.46, and accept @gotgenes/pi-permission-system v40
  
  The Pi peer range moves to `^1.1.0`, the line these packages are built and tested against.
  
  pi-permission-auto-review accepts `@gotgenes/pi-permission-system` v40, whose breaking change matches a bash rule written with an absolute path against the relative spelling of that path, leaving the authorizer surface unchanged. The spelling a rule matched, which v40 adds to an ask, reaches the reviewer with the rest of the request.
  
  Since Pi 1.0.4, `--tools` no longer removes MCP tools, so pi-task-governor starts its executors with `--no-mcp`: they work with their fixed tool set alone and connect to no MCP servers.
  
  pi-task-governor now requires jj 0.46. That release turns a workspace added to a colocated repository into a Git worktree by default, so task workspaces are added with `--no-colocate` and stay without `.git`, as the task environment and the developer prompt expect.

## 0.1.1

### Patch Changes

- [`fbd2a0a`](https://github.com/mzwing/pi-packages/commit/fbd2a0a156637e20fdb1c9e6d5b4f51d25b97985) Thanks [@mzwing](https://github.com/mzwing)! - chore: prove npmjs.com's connection

## 0.1.0

### Minor Changes

- [`a0c9a99`](https://github.com/mzwing/pi-packages/commit/a0c9a99c39ef57108e0d9b6bd9e95f2dbe0102ba) Thanks [@mzwing](https://github.com/mzwing)! - init(pi-session-hub): init project
