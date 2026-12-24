import { db } from "./db.ts";
import { NOT_IGNORED } from "./findings.ts";

export type Severity = "critical" | "high" | "medium" | "low";

export interface RuleDef {
  id: string;
  name: string;
  summary: string;
  group: string;
  severity: Severity;
  needs: string;
}

/** Every check the audit knows. The id is stored on each finding. */
export const RULES: RuleDef[] = [
  { id: "missing-file", group: "Files", severity: "critical", name: "File missing on disk",
    summary: "Sonarr or Radarr lists a file, but nothing exists at that path.",
    needs: "A path mapping and a readable library mount." },
  { id: "empty-file", group: "Files", severity: "critical", name: "Empty file",
    summary: "The file exists but is 0 bytes.",
    needs: "A path mapping and a readable library mount." },
  { id: "unreadable-media", group: "Files", severity: "high", name: "Arr cannot read the video",
    summary: "Sonarr or Radarr could not read any video details from the file. It may be damaged or still being written.",
    needs: "A synced library." },
  { id: "wrong-container", group: "Files", severity: "low", name: "MP4 hiding in a .mkv",
    summary: "The name says .mkv but the contents are MP4. Some players misread it and default tracks cannot be set.",
    needs: "A path mapping and a readable library mount." },
  { id: "orphan-file", group: "Files", severity: "medium", name: "Video no arr knows about",
    summary: "A video file in a library folder that neither Sonarr nor Radarr lists. Files changed in the last hour are ignored, and extras and trailers are skipped.",
    needs: "A path mapping, a readable library mount and a synced library." },
  { id: "not-hardlinked", group: "Storage", severity: "low", name: "Library copy not hardlinked",
    summary: "A library file has the same content as a torrent but is a separate copy, so the data is stored twice. Only files whose size matches a torrent file exactly are compared, and nothing is judged where the mount cannot show real inode numbers.",
    needs: "A connected torrent client (qBittorrent or rTorrent), a path mapping for its download folder, and direct-disk or serverino mounts." },
  { id: "original-audio", group: "Audio", severity: "high", name: "No original-language audio",
    summary: "The file has no audio track in the title's original language (Japanese for anime, Korean for K-drama). Untagged tracks are never flagged.",
    needs: "A synced library." },
  { id: "default-audio", group: "Audio", severity: "low", name: "Default audio is not the original language",
    summary: "The file starts playing in a language other than the title's original, although an original-language track is there. Each finding says whether a torrent shares the file, since that decides whether its flag can be changed safely. Untagged tracks are never judged.",
    needs: "A synced library, ffprobe, and the hardlink check (for the seeding comparison)." },
  { id: "no-subtitles", group: "Subtitles", severity: "medium", name: "No subtitles",
    summary: "The file has no subtitles, embedded or external. Whether Bazarr is searching does not matter: until some are found the file is hard to use. Files with English audio are skipped.",
    needs: "A synced Bazarr instance." },
  { id: "profile-subtitles", group: "Subtitles", severity: "medium", name: "Preferred subtitles missing",
    summary: "A quality profile expects subtitles in a preferred language when the default audio is different. Untagged tracks and unavailable external subtitle data are not judged.",
    needs: "A configured language in Settings, a synced library and Bazarr, ffprobe and a readable library mount." },
  { id: "torrent-cleanup", group: "Torrents", severity: "low", name: "Torrent cleanup candidate",
    summary: "A completed torrent in rTorrent that matches one of your cleanup rules below. Preview only: nothing is removed. Torrents with unknown metadata are not judged.",
    needs: "An rTorrent instance with the cleanup audit enabled." },
  { id: "missing-media", group: "Downloads", severity: "medium", name: "Monitored but no file",
    summary: "A monitored episode or movie that has been out for over a week and has no file. Items already downloading are left out, and specials are skipped.",
    needs: "A reachable arr." },
  { id: "download-stuck", group: "Downloads", severity: "medium", name: "Download stuck",
    summary: "Still downloading 3 days after it was grabbed (medium), or failed or stalled (high).",
    needs: "A reachable arr." },
  { id: "import-stuck", group: "Downloads", severity: "medium", name: "Import stuck",
    summary: "Finished downloading but not imported after 24 hours (medium), or blocked or failed for over an hour (high). The arr's own reason is shown.",
    needs: "A reachable arr." },
];

const byId = new Map(RULES.map((r) => [r.id, r]));

export interface RuleView extends RuleDef { enabled: boolean; defaultSeverity: Severity; openFindings: number }

export function listRules(): RuleView[] {
  const settings = new Map(db.prepare("SELECT rule_id, enabled, severity FROM rule_settings").all().map((r) => [String(r.rule_id), r]));
  // SAFETY: NOT_IGNORED is a fixed SQL fragment with a constant alias; no request value is interpolated.
  const counts = new Map(db.prepare(`SELECT f.check_id, COUNT(*) AS n FROM findings f WHERE f.resolved_at IS NULL AND ${NOT_IGNORED("f")} GROUP BY f.check_id`).all().map((r) => [String(r.check_id), Number(r.n)]));
  return RULES.map((r) => {
    const s = settings.get(r.id);
    return {
      ...r,
      severity: (s?.severity as Severity | null | undefined) ?? r.severity,
      defaultSeverity: r.severity,
      enabled: s ? Number(s.enabled) === 1 : true,
      openFindings: counts.get(r.id) ?? 0,
    };
  });
}

export const ruleEnabled = (id: string) => listRules().find((r) => r.id === id)?.enabled ?? false;
export const ruleSeverity = (id: string): Severity => listRules().find((r) => r.id === id)?.severity ?? "medium";

export function updateRule(id: string, patch: { enabled?: boolean; severity?: Severity }) {
  const def = byId.get(id);
  if (!def) throw new Error("Unknown rule");
  if (patch.severity && !["critical", "high", "medium", "low"].includes(patch.severity)) throw new Error("Bad severity");
  const cur = listRules().find((r) => r.id === id);
  const enabled = patch.enabled ?? cur?.enabled ?? true;
  const severity = patch.severity ?? cur?.severity ?? def.severity;
  db.prepare(`INSERT INTO rule_settings (rule_id, enabled, severity) VALUES (?, ?, ?)
              ON CONFLICT (rule_id) DO UPDATE SET enabled = excluded.enabled, severity = excluded.severity`)
    .run(id, enabled ? 1 : 0, severity);
}
