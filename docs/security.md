# Security and limitations

The production credential provider uses a complete process environment pair first and the user-profile `.env` second. The terminal setup CLI hides password input. Settings status masks both account values. MCP form elicitation carries only a confirmation boolean for credential deletion.

The `.env` contains plaintext credentials protected by filesystem permissions. CLI writes use mode 600 on macOS and Linux and a current-user ACL on Windows. The setup status reports broad file permissions. Client registration files contain the launch command and arguments.
Cookies/sesskey remain in memory. Each playback context receives only the LearnUs cookies from the current session. stdout is MCP-only. Runtime failures use fixed codes.

When automatic re-login is enabled, an expired session triggers one shared recovery and the interrupted request is tried once more. An unsuccessful recovery returns `AUTH_REQUIRED`. The authentication status tool directly checks the session. The setup tool can trigger an explicit login test.

Assignment submission uses the site's assignment controls. The prepared submission ID expires and stays bound to the authenticated account across session renewal. File hashes and assignment status are checked before upload. After an interruption, the client checks the assignment again and resumes a verified draft or returns the current state when it cannot confirm the previous save.

Cancellation uses the removal control for the signed-in user's submission and can remove its text and files. Attachment replacement uses the editable draft file manager and verifies the final attachment list and the replacement's hash. The response reports the submission status that LearnUs saved.

The playback tool opens a visible player by default. In headless mode it tries muted playback and opens a visible player when startup fails. Startup diagnostics report cookie presence, player detection and a count of media requests. Media sources identify only the origin and resource kind. Official attendance comes from the LearnUs completion report.
Download writes locally and has readOnlyHint=false. It requires a registered fileId, validates every redirect before obtaining cookies, restricts origin/path, sanitizes names, checks containment/symlink descendants, limits declared and streamed bytes, cleans partial files and publishes without overwriting.

HAR/authenticated HTML/downloads/private caches must not be committed. Fixtures are synthetic. Optional recorded research checks read ignored local data and report structural booleans.
Pattern-based secret checks cannot prove every arbitrary string harmless; review prospective staged files before publication.

Stable errors include CREDENTIALS_MISSING, AUTH_FAILED, AUTH_CHALLENGE_REQUIRED, AUTH_REQUIRED, NETWORK_ERROR, PARSE_ERROR, ENDPOINT_UNAVAILABLE, and DOWNLOAD_TOO_LARGE.
NETWORK_ERROR covers ordinary network/data timeout failures. Empty results and parser mismatches have distinct warning codes.

Data requests have 30-second timeouts; SSO has bounded page/login stages. Download uses a 30-second socket inactivity timeout, not a total-transfer deadline.
Shutdown handles EOF/SIGINT/SIGTERM with a ten-second cleanup ceiling. Windows signals can terminate at OS level; EOF tests graceful shutdown there.

## Known limitations

Theme/HTML changes may require parser updates. Unknown modules remain discoverable where canonical identity exists. Unsupported completion DOM remains unknown.
Missing evidence is not an obligation, confirmed deadline or absence. Equal-tier deadline conflicts remain unresolved with warnings. Availability dates are separate from attendance deadlines.

Only observed file adapters are enabled; resource/folder may require more research. Timetable storage exists but no live endpoint is connected.
Some older integration tests require nonempty entities. Live tests are opt-in and CI requires no secrets.
Host routing is model-controlled. The local stdio transport returns text JSON.

If sensitive material was ever committed, stop publishing and review credential rotation/history cleanup with the owner. Do not automatically rewrite history.
