# Librarrian

A librarian for a self-hosted media library. Librarrian compares what Sonarr and Radarr believe is in your
library with what the files actually contain, lists the problems it finds with the reason for each, and gives you
predictable, logged ways to fix them.

> Single user, self-hosted. It is meant for a trusted network, with a password or a reverse proxy in front.

## What it does

**Checks** (each one is a rule you can switch off or give a different severity on the Rules page):

| Rule | Finds |
| --- | --- |
| File missing on disk | The arr lists a file that is not there |
| Empty file | A zero-byte file |
| Arr cannot read the video | The arr failed to read the file; confirmed with ffprobe |
| MP4 hiding in a .mkv | The wrong container for the extension |
| Video no arr knows about | Files in a library folder that no title owns |
| Library copy not hardlinked | A library file that is a copy of a seeding torrent's file |
| No original-language audio | The title's original language is missing from every audio track (ffprobe-confirmed) |
| Default audio is not the original language | The file would start in a dub |
| No subtitles | No embedded or external subtitles |
| Preferred subtitles missing | A configured quality profile's preferred language is absent from full subtitles when default audio is in another language |
| Monitored but no file | Missing episodes and movies that have already been released |
| Download stuck / Import stuck | Queue items that are not progressing |

**Fixes** (started by a person from a group on the Issues page, with a preview and a confirmation first):
search for missing media, find subtitles through Bazarr, replace a file (blocklist, delete, search), import or
rescan an unknown file, move it to a trash folder with undo, flip the default audio track, and replace a copy with a
hardlink. The ones that change files themselves are off until you switch them on in Settings.

**Around the checks**
- **Dashboard:** overall health, per-instance progress, the top findings (each links to its group) and a few useless prizes.
- **Issues:** findings grouped by title, with Fix, Recheck, Ignore and Open in the arr.
- **Backfill:** a small, ordered batch of missing items searched on a schedule, with a per-item cooldown and a limit on
  tries, so trackers are not flooded. Never searches anything that has not been released.
- **Replacements:** what happened after a fix: searching, downloading, imported, or nothing found, with seeding state from qBittorrent or rTorrent.
- **Jobs and History:** run or schedule jobs (cron, UTC); every action and every webhook received is logged.
- **rTorrent cleanup audit:** configure named rules with nested AND/OR groups for ratio, time since completion, size,
  Cascade label, tracker hostname and active state. Any enabled rule can match. Schedule it from Jobs; matches appear on Issues as
  "Torrent cleanup candidate" and in the rTorrent row on the Dashboard; rules are on the Rules page. It never removes torrents or files. Completion age includes stopped time; unknown metadata is not a match.
  Tracker matching reads all tracker URLs but retains only their hostnames, never passkeys or full URLs.
- **Webhooks:** Sonarr and Radarr tell Librarrian when something changes, so a finding clears soon after the file is fixed.
- **Awards:** a pile of joke achievements computed from your library. Purely for fun.

## Principles

- **Accuracy over volume.** Every finding says why. Findings from the arr's metadata are confirmed with ffprobe where possible.
- **Predictable automation.** Nothing changes silently. Fixes are previewed, capped per run and logged to History.
- **Nothing is deleted without being named.** Destructive fixes say exactly what they will send.
- **No environment-variable feature toggles.** Features are switched in Settings.

## Run it

### Production (Docker)

```sh
docker build -t librarrian .
```

Use [`compose.prod.yaml`](compose.prod.yaml) as a template (on Unraid, as the container template):

- `/data` holds the SQLite database (settings, API keys, findings, history). Keep it private and back it up.
- Mount the library at the path Sonarr and Radarr use (for example `/mnt/user:/shares`), so the path mapping is `/shares` to `/shares`.
  Mount it read-only to audit only; fixes that write need write access and a matching user (`99:100` on Unraid).
- Open port 3000. On first visit you choose a password, or "Continue without a password" if a reverse proxy already guards it.

Then in Settings: add your instances (API key, URL), set the library path mappings, and press **Refresh now** on the Dashboard.
After syncing, Settings → Languages can assign a preferred language to a quality profile. The check uses ffprobe
for default audio and embedded subtitles, and synced Bazarr data for external subtitles. Forced-only subtitles do
not count as full subtitles; missing or untagged evidence is unknown. This does not change Bazarr or player settings.

### Development

```sh
docker compose up -d        # web on :5173 (Vite, hot reload), api on :3000 (tsx watch)
```

- Podman works with the `docker-compose` binary as the provider and `systemctl --user enable --now podman.socket`.
- The dev API mounts `/mnt/tower` read-only (an SMB mount of the Unraid shares); the write fixes cannot run there.
- Type checks: `cd web && npx tsc -b` and `cd server && npx tsc --noEmit`.
- Tooling: `mise install`, then `hk install` for git hooks. Commits must be [conventional commits](https://www.conventionalcommits.org). `hk check --all --slow` runs everything CI does.

## Security

- One shared password (scrypt), session cookie (HttpOnly, SameSite=Lax), login slow-down after repeated failures,
  and cross-site writes refused. It can be turned off in Settings when something else guards the address.
- API keys and the torrent client password are stored in the database in plain text, and never sent back to the browser.
  Protect the `/data` volume.
- Webhook addresses contain a secret and can be rotated. They are the one route open without a session.
- Use HTTPS (a reverse proxy) on anything but a trusted network.

## Layout

```
server/   Hono API on Node 26 (node:sqlite, no native modules), checks, fixes, jobs, scheduler
web/      Vite + React 19 + TypeScript + Tailwind v4 single-page app
Dockerfile        dev and production targets
compose.yaml      development stack
compose.prod.yaml production template
PRODUCT.md        who it is for and what it is trying to be
AGENTS.md         notes for AI coding agents working in this repo
```

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
