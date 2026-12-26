---
"@mzwing/pi-task-governor": minor
---

Add worker-role presets and runtime preset switching

Add declarative `preset` and `presets.<name>` config fields (merged preset by preset and role by role, with `null` clearing inherited optional fields and `preset`), optional `/governor coordinate [preset]`, and `/governor preset` commands (picker, switching, `show`/`list`, `clear`, `reset`, and `role` overrides) persisted in `.jj/pi-task-governor/state.json` without modifying `config.json`.
