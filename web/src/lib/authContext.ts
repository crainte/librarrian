import { createContext, useContext } from "react";
import type { AuthMode } from "@/lib/auth";

/** The sign-in mode, for the sidebar (sign out) and Settings (Access). */
export const AuthContext = createContext<{ mode: AuthMode; reload: () => void }>({ mode: "none", reload: () => undefined });
export const useAuthMode = () => useContext(AuthContext);
