import { Route, Routes } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { AuthContext } from "@/lib/authContext";
import AuthScreen from "@/pages/Auth";
import Layout from "@/components/Layout";
import Dashboard from "@/pages/Dashboard";
import Issues from "@/pages/Issues";
import Jobs from "@/pages/Jobs";
import History from "@/pages/History";
import Replacements from "@/pages/Replacements";
import Awards from "@/pages/Awards";
import Backfill from "@/pages/Backfill";
import Rules from "@/pages/Rules";
import Settings from "@/pages/Settings";

export default function App() {
  const { status, failed, reload } = useAuth();
  if (failed && !status) return <p className="p-6 text-bad">Cannot reach the API.</p>;
  if (!status) return null;
  if (status.mode !== "none" && !status.authed) return <AuthScreen mode={status.mode} onDone={reload} />;
  return (
    <AuthContext.Provider value={{ mode: status.mode, reload }}>
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="issues" element={<Issues />} />
        <Route path="rules" element={<Rules />} />
        <Route path="backfill" element={<Backfill />} />
        <Route path="awards" element={<Awards />} />
        <Route path="replacements" element={<Replacements />} />
        <Route path="jobs" element={<Jobs />} />
        <Route path="history" element={<History />} />
        <Route path="settings" element={<Settings />} />
      </Route>
    </Routes>
    </AuthContext.Provider>
  );
}
