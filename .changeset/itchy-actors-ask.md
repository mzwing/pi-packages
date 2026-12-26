---
"@mzwing/pi-model-info": patch
---

Adapt to Pi 1.12.0, skip non-chat models.json entries, and refine cache handling

Raise Pi peer dependencies to ^1.12.0, skip non-chat models.json entries (image and classifier), remove the obsolete samplingParamsByThinkingLevel workaround, write cache temp files with PID and UUID atomically, reuse only cache hits from preloaded, and simplify internal modules and naming.
