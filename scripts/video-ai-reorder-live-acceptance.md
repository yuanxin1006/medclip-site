# Local REORDER acceptance runner

Implementation and local tests do not execute this runner's network adapters.
The entry point accepts exactly one argument: `--mode=preflight` or `--mode=live`.
Live additionally requires `MEDCLIP_ALLOW_REORDER_LIVE=YES`; the variable by itself
never selects a mode. Errors stop the run without resubmission or fallback.

For a separately authorized Windows preflight, start the existing local editor
at `http://localhost:3000` (or set `MEDCLIP_BASE_URL` to another loopback origin).
Use the existing safe test account. Configure these local environment values;
never put credentials in source control:

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `MEDCLIP_TEST_USER_A_EMAIL`, `MEDCLIP_TEST_USER_A_PASSWORD`
- `SUPABASE_ACCESS_TOKEN` for read-only deployment metadata/source download
- `MEDCLIP_INTERNAL_LIVE_VALIDATION_SECRET` for the existing trusted fixture proof
- `MEDCLIP_REORDER_VIDEO_A`, `MEDCLIP_REORDER_VIDEO_B`, `MEDCLIP_REORDER_VIDEO_C`:
  paths to real disposable browser-compatible MP4 files
- `MEDCLIP_REORDER_AUDIO`: path to a real short disposable WAV narration
- Optional `MEDCLIP_PLAYWRIGHT_MODULE`: installed Playwright module location;
  defaults to the existing Windows runtime convention

Prefer a short narration (about 3 seconds) and videos longer than the narration.
Generation must produce one to three clips. The fixture uses production timeline
split and asset replacement controls to obtain exactly three clips bound to the
three uploaded files in A,B,C order. More than three generated clips, missing
registrations, or unsupported media stop before submission. Nothing fabricates
owned clips through draft writes. The browser context is disposable and its
local media object URLs are released when it closes.

Preflight authenticates the existing test user, checks the session, checks v68
and SHA-256 identity of the ai-tasks transitive local source graph (CRLF normalized),
executes exactly one existing `valid_reorder_c_before_a` trusted provider-free
fixture, then builds and validates the owned editor fixture. It never clicks AI.
Source download uses the installed Supabase CLI API route in a temporary directory.

```powershell
pnpm.cmd verify:video-ai-reorder-live-preflight
```

Only after separate live authorization:

```powershell
$env:MEDCLIP_ALLOW_REORDER_LIVE = "YES"
try {
    pnpm.cmd verify:video-ai-reorder-live
}
finally {
    Remove-Item Env:MEDCLIP_ALLOW_REORDER_LIVE -ErrorAction SilentlyContinue
}
```

Live repeats all gates before one fixed DeepSeek request. The browser intercepts
and rejects additional AI requests, other providers, altered requirements,
altered safe contexts, credential validation, and unrelated remote origins.
The existing response-first harness captures bounded response evidence and
editor-specific completion. Assertions inspect committed editor state and the
actual EditorStudio preview/export segment plan, followed by production Undo and
Redo. This checks render-plan order without encoding or downloading a movie.
Reading committed React state is intentionally fail-closed if editor internals
change; persisted metadata alone cannot establish asset ownership.

Local provider-free verification:

```powershell
node --experimental-strip-types --test scripts/run-video-ai-reorder-live-acceptance.test.mjs scripts/video-ai-live-acceptance-harness.test.ts
pnpm.cmd test
pnpm.cmd typecheck
pnpm.cmd build
```

Neither preflight nor live was executed during implementation. No remote version
or identity assertion in a mock test is evidence of current remote deployment.

## Safe failure diagnostics

The ordinary preflight command now emits only fixed diagnostic fields on failure:

```text
REORDER_PREFLIGHT_BLOCKED
GATE = AUTH_HEALTH
CODE = NETWORK_UNREACHABLE
PROVIDER_CALLS = 0
RETRY = 0
FALLBACK = NONE
```

No debug flag or environment variable is needed. Failure exits nonzero. Gate/code
values come from `video-ai-reorder-diagnostics.mjs`; raw errors, stacks, assertion
values, URLs, credentials, responses and editorContext are never printed or saved.
There is no diagnostic report file. Unknown errors use the current gate's fixed
coarse code; failures outside a known gate use INTERNAL/INTERNAL_SAFE_FAILURE.
AUTH_HEALTH uses HTTP_FAILURE for a non-success response and NETWORK_UNREACHABLE
for a rejected health request. These codes identify stages, not upstream causes.

The implemented stage order is MODE_VALIDATION, ENV_CONFIGURATION,
SUPABASE_URL_VALIDATION, ENV_CONFIGURATION (client creation), AUTH_HEALTH,
AUTH_SIGN_IN, AUTH_GET_USER, REMOTE_VERSION, REMOTE_SOURCE_IDENTITY,
REMOTE_REORDER_SMOKE, BROWSER_LAUNCH, EDITOR_LOAD, OWNED_MEDIA_SETUP,
PROJECT_GENERATION, PROJECT_OPEN, THREE_CLIP_SETUP, ASSET_REPLACEMENT,
PROJECT_STATE_VALIDATION, OWNERSHIP_VALIDATION, SAFE_CONTEXT_ORDER,
TARGET_REFERENCE_GATE, SAFE_CONTEXT_ORDER, CLEANUP. Nested fixture setup repeats
state and ownership validation after generation. There is no Git/worktree gate.
Live-only assertions use LIVE_ACCEPTANCE after the preflight gates.

Cleanup cannot replace a primary failure: an additional CLEANUP_STATUS = FAILED
is emitted. If the main flow succeeds but cleanup fails, the run fails with
CLEANUP/CLEANUP_FAILED. Temporary source-download cleanup follows the same rule.
Successful preflight retains result/providerCalls and adds bounded PASS evidence
for v68 identity, remote smoke, the owned fixture, A,B,C order, target C/reference A.
No retries, fallback, provider submissions or live authorization changes are added.

Provider-free diagnostic tests (all adapters mocked):

```powershell
node --experimental-strip-types --test scripts/video-ai-reorder-diagnostics.test.mjs
```

Running the real preflight still requires separate authorization and accesses
Supabase. These diagnostic tests do not execute that command.

For offline verification only, an optional local preload blocks Node fetch,
HTTP(S) requests and TCP connections before they can leave the process:

```powershell
$env:NODE_OPTIONS = '--require=./scripts/video-ai-reorder-offline-guard.cjs'
$env:NEXT_TELEMETRY_DISABLED = '1'
pnpm.cmd test
pnpm.cmd typecheck
pnpm.cmd build
```

Use a dedicated verification shell and close it afterward. Do not use the offline
preload for an authorized real preflight; it intentionally blocks network access.
