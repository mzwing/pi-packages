---
"@mzwing/pi-session-hub": minor
---

Adapt to Pi 1.12.0, rename mailEvent export, and tighten session file handling

Raise Pi peer dependencies to ^1.12.0 and typebox peer dependency to ^1.3.27.

Breaking change (0.y.z minor): rename the ./api export MAIL_EVENT to mailEvent.

Validate session ids with assertValidSessionId (including Windows reserved device names), write atomic temp files with PID, UUID, and 0o600 permissions, track an incremental confirm cursor invalidated on session_tree, and walk readTranscript backwards with bounded text extraction.
