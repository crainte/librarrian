import { useEffect, useState } from "react";
import { Button, Card, CardHeader, Empty } from "@/components/ui";
import { getLanguageProfiles, saveLanguageProfile, type LanguageProfile } from "@/lib/data";

const languages = [
  ["eng", "English"], ["jpn", "Japanese"], ["kor", "Korean"], ["spa", "Spanish"],
  ["fre", "French"], ["ger", "German"], ["ita", "Italian"], ["por", "Portuguese"],
] as const;

function ProfileRow({ profile }: { profile: LanguageProfile }) {
  const [saved, setSaved] = useState(profile.language ?? "");
  const [language, setLanguage] = useState(profile.language ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setError(null);
    try {
      await saveLanguageProfile({ instanceId: profile.instanceId, profileId: profile.profileId, language: language || null });
      setSaved(language);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <li className="px-4 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <p className="font-semibold">{profile.profileName}</p>
          <p className="text-xs text-muted">{profile.instanceName}</p>
        </div>
        <div className="flex items-center gap-2">
          <select aria-label={`Preferred language for ${profile.profileName} in ${profile.instanceName}`} value={language} disabled={busy} onChange={(e) => setLanguage(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-line bg-bg px-3 py-1.5 text-sm text-fg focus:border-accent sm:w-40 sm:flex-none">
            <option value="">Not configured</option>
            {language && !languages.some(([code]) => code === language) && <option value={language}>{language}</option>}
            {languages.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
          <Button variant="primary" disabled={busy || language === saved} onClick={() => void save()}>{busy ? "Saving" : "Save"}</Button>
        </div>
      </div>
      {error && <p className="mt-2 text-bad" role="alert">{error}</p>}
    </li>
  );
}

export default function LanguageProfilesCard() {
  const [profiles, setProfiles] = useState<LanguageProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true); setError(null);
    try { setProfiles(await getLanguageProfiles()); } catch (e) { setError((e as Error).message); } finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  return (
    <Card className="mb-4">
      <CardHeader title="Languages" subtitle="Choose a preferred language for each quality profile. When default audio is in another language, subtitles in the preferred language are expected. This does not change Bazarr or select subtitles in your player."
        action={<Button disabled={loading} onClick={() => void load()}>{loading ? "Loading" : "Refresh"}</Button>} />
      {error && <p className="px-4 py-3 text-bad" role="alert">Cannot load profiles: {error}</p>}
      {profiles?.length === 0 && !error && <Empty title="No quality profiles" hint="Sync a Sonarr or Radarr library, then refresh." />}
      {profiles && profiles.length > 0 && <ul className="divide-y divide-line">{profiles.map((p) => <ProfileRow key={`${p.instanceId}:${p.profileId}:${p.language ?? ""}`} profile={p} />)}</ul>}
    </Card>
  );
}
