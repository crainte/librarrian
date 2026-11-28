import { useState } from "react";
import { ChevronsLeft, ChevronsRight, LogOut, ListOrdered, Replace, LayoutDashboard, History as HistoryIcon, ListChecks, Play, Settings as Cog, SlidersHorizontal, Trophy } from "lucide-react";
import { NavLink, Outlet } from "react-router-dom";
import Logo from "@/components/Logo";
import { useAuthMode } from "@/lib/authContext";
import { auth } from "@/lib/auth";
import { cx } from "@/components/ui";

const nav = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/issues", label: "Issues", icon: ListChecks },
  { to: "/backfill", label: "Backfill", icon: ListOrdered },
  { to: "/replacements", label: "Replacements", icon: Replace },
  { to: "/rules", label: "Rules", icon: SlidersHorizontal },
  { to: "/jobs", label: "Jobs", icon: Play },
  { to: "/history", label: "History", icon: HistoryIcon },
  { to: "/awards", label: "Awards", icon: Trophy },
  { to: "/settings", label: "Settings", icon: Cog },
];

const KEY = "librarrian.sidebar.collapsed";

export default function Layout() {
  // Remembered between visits. Icons only when collapsed, with the name as a tooltip.
  const { mode, reload } = useAuthMode();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(KEY) === "1");
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    localStorage.setItem(KEY, next ? "1" : "0");
  };
  return (
    <div className="flex h-full">
      <aside className={cx("hidden shrink-0 flex-col border-r border-line bg-surface p-3 transition-[width] md:flex", collapsed ? "w-[3.75rem]" : "w-48")}>
        <div className={cx("mb-6 flex items-center gap-2 text-base font-semibold", collapsed ? "justify-center" : "px-2")}>
          <Logo size={collapsed ? 26 : 22} className="shrink-0" />
          {!collapsed && "Librarrian"}
        </div>
        <nav className="flex flex-col gap-1">
          {nav.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              title={collapsed ? label : undefined}
              aria-label={label}
              className={({ isActive }) =>
                cx(
                  "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition",
                  collapsed && "justify-center px-0",
                  isActive ? "bg-raised text-fg" : "text-muted hover:bg-raised/60 hover:text-fg",
                )
              }
            >
              <Icon size={16} className="shrink-0" /> {!collapsed && label}
            </NavLink>
          ))}
        </nav>
        {mode === "password" && (
          <button
            type="button"
            onClick={() => void auth.logout().then(reload)}
            title="Sign out"
            aria-label="Sign out"
            className={cx("mt-auto flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-muted transition hover:bg-raised/60 hover:text-fg", collapsed && "justify-center px-0")}
          >
            <LogOut size={16} className="shrink-0" /> {!collapsed && "Sign out"}
          </button>
        )}
        <button
          type="button"
          onClick={toggle}
          aria-label={collapsed ? "Expand menu" : "Collapse menu"}
          title={collapsed ? "Expand menu" : "Collapse menu"}
          className={cx("flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-muted transition hover:bg-raised/60 hover:text-fg", collapsed && "justify-center px-0", mode !== "password" && "mt-auto")}
        >
          {collapsed ? <ChevronsRight size={16} /> : <><ChevronsLeft size={16} /> Collapse</>}
        </button>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex gap-1 border-b border-line bg-surface p-2 md:hidden">
          {nav.map(({ to, label, end }) => (
            <NavLink key={to} to={to} end={end} className={({ isActive }) => cx("rounded-lg px-3 py-1.5 text-sm", isActive ? "bg-raised" : "text-muted")}>
              {label}
            </NavLink>
          ))}
        </header>
        <main className="flex-1 overflow-y-auto p-4 md:px-7 md:py-5">
          <div className="mx-auto max-w-6xl">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
