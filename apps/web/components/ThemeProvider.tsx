"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type Skin = "cyber" | "minimal" | "notebook";
export type Theme = "light" | "dark";

export const SKIN_KEY = "socrat-skin";
export const THEME_KEY = "socrat-theme";
export const DEFAULT_SKIN: Skin = "minimal";

/**
 * Runs pre-paint from an inline <script> in layout so the first frame is
 * already painted with the persisted skin/theme (no flash).
 */
export const THEME_INIT_SCRIPT = `(function(){try{var d=document.documentElement;var s=localStorage.getItem(${JSON.stringify(SKIN_KEY)});d.dataset.skin=(s==="cyber"||s==="minimal"||s==="notebook")?s:${JSON.stringify(DEFAULT_SKIN)};var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});if(t!=="light"&&t!=="dark"){t=window.matchMedia&&matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}d.dataset.theme=t;}catch(e){}})();`;

interface ThemeCtx {
  skin: Skin;
  theme: Theme;
  setSkin: (s: Skin) => void;
  setTheme: (t: Theme) => void;
  /** False during SSR / first client render — gate the switcher UI on it. */
  mounted: boolean;
}

const Ctx = createContext<ThemeCtx>({
  skin: DEFAULT_SKIN,
  theme: "light",
  setSkin: () => {},
  setTheme: () => {},
  mounted: false,
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [skin, setSkinState] = useState<Skin>(DEFAULT_SKIN);
  const [theme, setThemeState] = useState<Theme>("light");
  const [mounted, setMounted] = useState(false);
  const fadeTimer = useRef<number | undefined>(undefined);

  // brief crossfade on user-initiated toggles only — never at load, so it
  // can't fight the pre-paint init script
  const crossfade = useCallback(() => {
    const el = document.documentElement;
    el.classList.add("theme-switching");
    window.clearTimeout(fadeTimer.current);
    fadeTimer.current = window.setTimeout(
      () => el.classList.remove("theme-switching"),
      320,
    );
  }, []);

  useEffect(() => {
    const d = document.documentElement.dataset;
    if (d.skin === "cyber" || d.skin === "minimal" || d.skin === "notebook") {
      setSkinState(d.skin);
    }
    if (d.theme === "dark" || d.theme === "light") setThemeState(d.theme);
    setMounted(true);
  }, []);

  const setSkin = useCallback(
    (s: Skin) => {
      crossfade();
      setSkinState(s);
      document.documentElement.dataset.skin = s;
      try {
        localStorage.setItem(SKIN_KEY, s);
      } catch {}
    },
    [crossfade],
  );

  const setTheme = useCallback(
    (t: Theme) => {
      crossfade();
      setThemeState(t);
      document.documentElement.dataset.theme = t;
      try {
        localStorage.setItem(THEME_KEY, t);
      } catch {}
    },
    [crossfade],
  );

  return (
    <Ctx.Provider value={{ skin, theme, setSkin, setTheme, mounted }}>
      {children}
    </Ctx.Provider>
  );
}

export const useTheme = () => useContext(Ctx);
