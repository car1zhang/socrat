"use client";

import * as ToggleGroup from "@radix-ui/react-toggle-group";
import { useTheme, type Skin } from "./ThemeProvider";

const SKINS: { value: Skin; label: string }[] = [
  { value: "minimal", label: "Minimal" },
  { value: "notebook", label: "Notebook" },
  { value: "cyber", label: "Cyberpunk" },
];

export function ThemeSwitcher() {
  const { skin, theme, setSkin, setTheme, mounted } = useTheme();
  if (!mounted) return null;
  return (
    <div className="switcher">
      <ToggleGroup.Root
        type="single"
        value={skin}
        aria-label="Skin"
        onValueChange={(v) => {
          if (v === "cyber" || v === "minimal" || v === "notebook") setSkin(v);
        }}
        style={{ display: "contents" }}
      >
        {SKINS.map((s) => (
          <ToggleGroup.Item key={s.value} value={s.value}>
            {s.label}
          </ToggleGroup.Item>
        ))}
      </ToggleGroup.Root>
      <span className="sw-div" />
      <button
        className="mode-btn"
        aria-label="Toggle light or dark mode"
        onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
      >
        {theme === "dark" ? "☀" : "☾"}
      </button>
    </div>
  );
}
