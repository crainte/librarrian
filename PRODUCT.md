# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack
Web: Vite + React 19 + TypeScript + Tailwind v4. Server: Hono on Node 26 with `node:sqlite`. Development runs via `docker compose up` (Podman) with hot reload; production is one container (see README).

## Users
A single self-hoster (the author) running a media stack on an Unraid server: Sonarr, Radarr, Bazarr, a torrent client (qBittorrent, now rTorrent), Jellyfin and more. Libraries are SMB-mounted locally under `/mnt/tower/` (anime, movies, television, torrent) for development. Opens the app to see library health, find what needs attention, fix it, and watch what scheduled automation did.

## Product Purpose
A librarian for a self-hosted media library. It compares what the files actually contain with what Sonarr/Radarr believe, surfaces problems accurately, and directs the user to a prioritized to-do list ("Fix issues here"). Success: the user can tell at a glance whether the library is healthy, how far an audit has progressed, and exactly what needs their attention, without wading through noise.

## Positioning
Health-first, not findings-dump. Librarrian leads with overall and per-instance health and progress, then a short, accurate, prioritized list of things needing attention.

## Operating Context
- Supports N Sonarr instances and N Radarr instances, each with name, URL, API key, enabled flag.
- Also talks to Bazarr (subtitles) and a torrent client, qBittorrent or rTorrent (seeding state, read-only). Jellyfin is not integrated.
- Development reads the library over an SMB mount at `/mnt/tower` (read-only); production runs on Unraid with direct disk access.
- Deployed as one container alongside the Unraid stack.

## Capabilities and Constraints
- Fixes exist and are started by a person with a preview and a confirmation. Fixes that change files themselves are off until switched on in Settings. Scheduled auto-fixes are the goal: only predictable, bounded, logged ones.
- Path mapping between arr-reported paths and mounted paths is configured in Settings.

## Brand Commitments
Name: Librarrian. Logo: three book spines on a shelf, one leaning (`web/src/components/Logo.tsx`, `web/public/favicon.svg`).

## Evidence on Hand
Never fabricate findings, counts or health numbers.

## Product Principles
1. Health and progress first: always show overall state, per-instance status and audit progress before details.
2. Accuracy over volume: show fewer, trustworthy findings; no false-positive noise. Every finding says why.
3. Predictable and visible automation: nothing changes silently; fixes are previewed, auto-fixes opt-in, scheduled, capped and fully logged.
4. Direct path to action: a prominent route from "something needs attention" to the to-do list for fixing it.
5. Never everything at once: layered hierarchy, summary then drill-down.

## Accessibility & Inclusion
No specific requirement stated. Single-user tool; keep contrast and keyboard operation sound by default.
