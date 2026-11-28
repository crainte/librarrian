# AGENTS.md

Notes for AI coding agents working in this repository. Read `PRODUCT.md` first for what the product is for, and
`README.md` for what exists. This file is about how to work here.

## Layout

- `server/src/` Hono API (Node 22, `node:sqlite`, no native modules). Entry: `index.ts` (all routes).
  - `db.ts` schema and migrations; `findings.ts` findings store; `rules.ts` rule registry; `audit.ts` orchestrator
    over `checks/*`; `fixes.ts` plan/run for every fix; `jobs.ts` + `scheduler.ts` (croner, UTC); `sync.ts` inventory
    sync; `replacements.ts`, `searches.ts` (Backfill), `subtitles.ts`; `hooks.ts` arr webhooks; `auth.ts` sign-in;
    `events.ts` History; `awards.ts` + `award-names.ts` + `metrics.ts` the joke awards.
- `web/src/` React SPA. `pages/` one file per route, `components/ui/index.tsx` the shared primitives, `lib/data.ts`
  data hooks and API types, `lib/instances.ts` the instance store.
- The project folder is still called `janitarr`; the app is **Librarrian** (renamed). Do not rename the folder.

## Commands

```sh
docker compose up -d                    # dev stack: web :5173, api :3000 (compose project name: librarrian)
docker compose restart api              # needed if tsx watch stops reloading (see gotchas)
cd web && npx tsc -b                    # web type check
cd server && npx tsc --noEmit -p .      # server type check
docker build --target prod -t librarrian:test .   # production image (build from the repo root)
```

## Commits, hooks and CI

- Commits and PR titles must be **conventional commits** (`feat:`, `fix(scope):`, `chore(deps):` ...). git-cliff builds
  the version and `CHANGELOG.md` from them and drops anything else. `hk` enforces it in the `commit-msg` hook and in CI.
- Tools come from `mise.toml` (`mise install`); gates are defined once in `hk.pkl`. Run `hk install` once to set up the
  hooks (pre-commit and pre-push type checks, commit-msg lint). `hk check` is the fast set; `hk check --all --slow`
  is everything CI runs (build, `npm audit`, image build, actionlint).
- CI (`.github/workflows/ci.yml`) is one job per hk step. Trusted events use the `RUNNER` repo variable (self-hosted
  runners); pull requests always use GitHub-hosted.
- Releases: run the **Release PR** workflow (bumps `web` and `server` versions via `scripts/bump-version.sh` and
  updates `CHANGELOG.md`). Merging it makes `release.yml` tag, create the GitHub release and publish
  `ghcr.io/crainte/librarrian`. Do not tag by hand.

Tests: `cd server && npm test` (node:test via tsx, in-memory SQLite) and `cd web && npm test` (vitest). They cover pure
logic only (queue classification, release dates, replacement status, default-audio judgement, path mapping, cron
limits, formatting); there are no tests that call a real arr. Add a test with any change to that kind of logic.
Lint is Biome (`biome lint`, config in `biome.json`); `useExhaustiveDependencies` is off because the data hooks use
a deliberate refetch key. Verify with the type checks and tests, then against the running API with `curl`
(`localhost:5173/api/...` through the Vite proxy). Pure logic has been checked with throwaway fixtures; delete them after.
The UI is rarely viewed by the agent, so say plainly when something has not been seen in a browser.

## Conventions

- **No environment variables for feature toggles.** Use the `settings` key/value table (pattern: `searches.ts`,
  `hardlink.ts`, `SearchLimits.tsx`, `Features.tsx`). Env vars are for paths and ports only (`DB_PATH`, `PORT`).
- **Writes are opt-in, previewed and logged.** Every fix has a plan (preview) and a run that requires the expected
  count to match, logs to History, and is capped per run. Features that write files themselves (hardlink, trash,
  default audio) are off by default behind a Settings switch; the disabled tooltip reads exactly
  "This feature is disabled, enable it in settings".
- **Accuracy over volume.** A finding must say why. Never fabricate counts, findings or health. Unknown is not a finding.
- **Be careful with the user's library and trackers.** Backfill is small batches with a cooldown and try limit and never
  searches unreleased media. Never guess or retry credentials (qBittorrent bans the IP).
- **Secrets:** API keys and passwords live server-side in SQLite only. Never return them to the browser, log them, or
  write them to files. Do not paste credentials into commands you leave in history.
- **SQL:** use prepared statements with bound values. Interpolating is allowed only for fixed allowlists or fixed
  fragments (`NOT_IGNORED(alias)`, column allowlists), with a `// SAFETY:` comment. pi-lens still flags a few of these
  (`db.ts`, `sync.ts`, `rules.ts`) as `sql-injection`; they were reviewed and are false positives.
- **TypeScript:** avoid `as unknown as` and comma expressions; where a cast is unavoidable, add a `// SAFETY:` comment.
  The server uses `allowImportingTsExtensions` (imports end in `.ts`).
- **Findings** are unique per `(instance_id, check_id, file_ext_id)`; `file_ext_id` is a text subject (a file id, or a
  folder/queue item). They are never deleted, only stamped `resolved_at`. Scoped checks take an optional `only` media id.
- **History** (`events`): categories `job | instance | rule | paths | fix | hook`. Log every action; never log keys.

### UI

- Dark by default, 13px compact type, slate surfaces and a green accent (`web/src/index.css` tokens). Severity colours:
  critical red, high amber, medium blue, low grey.
- Filters use `Pill`, `FilterRow` and `FilterSelect` from `components/ui`; do not invent new filter styles. Instance
  dropdowns are right-aligned and only shown when more than one instance exists.
- Settings cards use `mb-4`. Use `Badge` (rounded rectangle), `NumberField` instead of native number spinners, and the
  `Logo` component rather than a text or icon logo.
- Job and History output is terminal-style monospace, collapsed behind a chevron when it has several lines.
- Phone layout matters: stack rows on narrow screens.
- Quiet copy: terse labels, no filler, no em dashes. Name things by what the user sees (instance names from Settings,
  not product names, in links such as "Open in {name}").

## Gotchas

- **tsx watch** can stop reloading after a `sed -i` edit (the file is replaced via rename). Prefer in-place edits
  (a small Python read/write), or `docker compose restart api`.
- Editing server files while an audit runs restarts the API and fails the job as "Interrupted by restart".
- The api container's SQLite is shared with the app; out-of-app scripts must set `PRAGMA busy_timeout` or the API can
  crash with "database is locked". Copy scripts in with `docker compose cp` and run them with `docker compose exec -T api node`.
- SQLite string literals use single quotes; double quotes are identifiers.
- The Vite dev proxy must keep `changeOrigin: false`, or the API's cross-site check sees the wrong `Host` and refuses every write.
- The dev library is an SMB mount (`/mnt/tower`, read-only). Over SMB: paths with `: " < > | ? *` can fail to stat
  (treated as unverifiable on network mounts), cold-cache audits take many minutes, and inodes are unreliable on the
  anime mount (the hardlink rule skips it). Production runs on Unraid with direct disk access, where none of this applies.
- Test fixtures: use high ids (9900001+) so they never collide with real rows, and remove them afterwards.
- Sonarr `history/since` is slow; replacements keep an incremental in-memory cache.
- Bazarr has no endpoint to change monitoring, so there is no such fix.

## Before you finish

Run both type checks, make sure no test data is left in the dev database, and do not leave the dev webhook,
passwords or test rows behind. State what was verified and what was not.
