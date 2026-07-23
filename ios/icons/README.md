# Icon archive

App-icon glyph sources (active and retired), kept so directions stay
recoverable without digging through git history. The active icon lives in
`ios/Socrat/AppIcon.icon/` (Liquid Glass) with its iOS 17/18 fallback in
`Socrat/Assets.xcassets/AppIcon.appiconset/`.

- `question-socrat.svg` / `question-glyph.svg` — the ACTIVE icon (shipped
  2026-07-23, briefly retired for the brain the same day, reinstated):
  Arial Rounded MT Bold question mark in gold (#D4AF37). Fallback = white
  question mark on gold tile; glyph = golden question mark on transparent
  for the glass layer. Socrat teaches by asking.
- `brain-socrat.svg` / `brain-glyph.svg` — RETIRED (2026-07-23, same day):
  top-down brain in gold — two lumpy hemispheres, longitudinal fissure,
  round-capped gyri grooves carved via one shared mask.

Regenerate after editing:
    rsvg-convert -w 1024 -h 1024 icons/question-socrat.svg -o Socrat/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png
    rsvg-convert -w 1024 -h 1024 icons/question-glyph.svg -o Socrat/AppIcon.icon/Assets/socrat-glyph.png
