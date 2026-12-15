# Theming reference

Full token contract, preset catalog, and `theme`-block field reference for intake-form. Read this when a form needs custom theming beyond the three quick-start patterns (preset / hue / palette) in SKILL.md.

Forms are themed via a single layer of CSS custom properties (`--if-*`) defined in `ifbase.css` under `:root` and `:root[data-theme="<preset>"]`. **Do not** write per-form CSS files or inline `<style>` blocks. To customize a form's look, set the `theme` block in the spec; the renderer translates spec values into the `--if-*` tokens via `applyTheme(spec)` in `ifbase.js`.

## Token layer (the contract)

| Group | Tokens | Notes |
|---|---|---|
| Brand hue | `--if-hue`, `--if-hue-accent` | Single hue anchor; OKLCH-only colors derive from it. |
| Surfaces | `--if-color-bg`, `--if-color-surface`, `--if-color-surface-soft` | Tinted toward `--if-hue` at chroma ≤0.005. Never `#fff`. |
| Borders | `--if-color-border`, `--if-color-border-strong` | Tinted neutrals at chroma ≤0.013. |
| Text | `--if-color-text`, `--if-color-text-muted`, `--if-color-text-dim` | Tinted neutrals; `--if-color-text` at L≈18% (never `#000`). |
| Accent | `--if-color-accent`, `--if-color-accent-hover`, `--if-color-accent-soft`, `--if-color-accent-soft2`, `--if-color-accent-ring` | The committed brand color and its supporting tints. |
| Semantic | `--if-color-success`, `--if-color-warning`, `--if-color-danger`, `--if-color-info-*` | Independent hues. |
| Type stacks | `--if-font-sans`, `--if-font-serif`, `--if-font-mono`, `--if-font-display`, `--if-font-body` | Themes swap to flip the form's voice. |
| Type scale | `--if-text-meta`, `--if-text-xs`, `--if-text-sm`, `--if-text-base`, `--if-text-md`, `--if-text-lg`, `--if-text-xl`, `--if-text-2xl` | Calibrated for compact form UI. |
| Weights | `--if-weight-regular`, `--if-weight-medium`, `--if-weight-semibold`, `--if-weight-bold` | |
| Tracking & leading | `--if-tracking-{tight,snug,normal,wide,wider}`, `--if-leading-{tight,snug,normal,relaxed}` | |
| Spacing | `--if-space-1` … `--if-space-12` (4px base) | |
| Density | `--if-density` (0.85 compact, 1 default, 1.15 airy) | Multiplier for spacing/sizing. |
| Radii | `--if-radius-{xs,sm,(none),lg,xl}` | |
| Motion | `--if-ease-out-{quart,quint,expo}`, `--if-duration-{fast,base,slow}` | Ease-out only. Honors `prefers-reduced-motion`. |
| Elevation | `--if-shadow-sm`, `--if-shadow-md` | Neutral-tinted shadows. |

## Rules

- **OKLCH only** for color tokens. Never `#000` / `#fff` / raw hex outside the `:root` token block.
- **Tint every neutral** toward `--if-hue` at chroma ≤0.013.
- **Animate `transform` and `opacity` only**, ease-out curves only, no bouncy/elastic.
- **New CSS rules MUST reference `var(--if-*)` tokens** — never reintroduce literal hex/rgb()/px values for themable properties. Legacy aliases (`--bg`, `--accent`, etc.) point to the new tokens for backwards compatibility; new code should not use them.

## Theme presets

Theme presets live as `[data-theme="<preset>"]` attribute-selector blocks in `ifbase.css`. The default theme is the unnamed `:root` block. Activate a preset by setting `<html data-theme="terminal">`, or (preferred) via the spec's `theme.preset` field.

### Preset catalog

| Preset | Typography | Palette | Motion | Density | Best for |
|--------|-----------|---------|--------|---------|----------|
| `slate` | Sans-serif | Architectural cool porcelain, cobalt-indigo accent (H=258); deep obsidian-slate dark mode | 120/180/280 ms | 1× | Modern executive & engineering briefs |
| `paper` | Sans-serif | Warm stone, forest-teal accent (H=182); espresso-charcoal dark mode | 120/180/280 ms | 1× | Calm printed-briefing feel |
| `studio` | Sans-serif | Neutral cool surfaces, violet accent (H=300); plum-charcoal dark mode | Snappy | 1× | Brand-heavy forms with section identity |
| `copper` | Sans-serif | Warm sand neutrals, burnished copper accent (H=38); walnut-graphite dark mode | 120/180/280 ms | 1× | Creative & product briefs |
| `nordic` | Sans-serif | Arctic mist neutrals, petrol-cyan accent (H=212); fjord-navy dark mode | 120/180/280 ms | 1× | Technical & analytical briefs |
| `default` | Sans-serif system stack | Blue-tinted neutrals, WCAG-AA accent; dark mode supported | 120/180/280 ms | 1× | General intake, SaaS-style |
| `editorial` | Serif (Iowan Old Style / Baskerville) | Warm parchment bg, ink-blue accent (H=230) | 150/240/380 ms | 1.15× (airy) | Book/manuscript review, literary content |
| `kraft` | Sans-serif | Warm amber-tinted neutrals, terracotta accent (H=55) | Slower quint | 1.05× | Legacy warm brand voice |
| `terminal` | Monospace (ui-monospace / SF Mono / Fira Code) | Dark surface `oklch(12%)`, bright green accent H=150 | 80/120/180 ms (snappy) | 0.9× (compact) | CLI tools, developer intake |

Every preset ships with `[data-theme=...]` CSS blocks in `ifbase.css`, supports runtime **Light / Dark** mode (`data-mode`) and **Typeface** pairings (`data-font`: `inter`, `jakarta`, `editorial`, `plex`, `system`) from the top-bar **Settings** popover (persisted in `localStorage`), and passes the accessibility audit.

### Runtime theme switcher

Every rendered form includes a **Theme** button in the top bar that lets the human
switch preset live, without rebuilding. The menu is built from `THEME_PRESETS` in
`ifbase.js` and lists all five presets; picking one rewrites `<html data-theme="…">`.

The switcher changes only the preset. A spec's `hue` and per-token `palette` overrides
are applied at load and are **not** reverted by switching, so a form with heavy
per-token overrides may look similar across presets — that is expected, because
palette overrides win over preset values (see **Resolution order** below).

When adding a preset, update **all three** of `theme.schema.json` (the `preset` enum),
`ifbase.css` (the `[data-theme]` block), and `THEME_PRESETS` in `ifbase.js`. Shipping
only the CSS leaves the preset valid in a spec but unreachable from the UI; shipping
only the schema entry leaves a dead enum value that silently renders as `default`.

`node tools/reach-test.mjs` enforces all three, and fails if the picker offers a preset
the schema disallows. Run it alongside `axe-audit.mjs` after adding a preset — the axe
audit checks contrast, the reachability gate checks the preset can actually be chosen.

## Theme block (spec)

The spec's optional `theme` object is translated to CSS custom-property writes on `<html>` at form load via `applyTheme(spec)` in `ifbase.js`. Field reference:

| Field | Type | Effect |
|---|---|---|
| `preset` | preset name | Sets `<html data-theme="…">`. Activates that preset's CSS block. All five enum values (`default`, `editorial`, `terminal`, `kraft`, `studio`) have shipped CSS blocks. |
| `hue` | number 0–360 | Sets `--if-hue`. Shifts the entire tinted-neutrals + accent palette to a new hue without touching individual tokens. |
| `palette.<token>` | OKLCH string | Per-token override. Keys (no `--if-color-` prefix): `accent`, `accent-hover`, `accent-soft`, `accent-soft2`, `bg`, `surface`, `surface-soft`, `border`, `border-strong`, `text`, `text-muted`, `text-dim`, `success`, `warning`, `danger`. Values must be valid OKLCH strings (e.g., `"oklch(48% 0.13 235)"`). Hex/rgb is forbidden. |
| `typography.display` | `sans` \| `serif` \| `mono` | Sets `--if-font-display` (used by display headings). |
| `typography.body` | `sans` \| `serif` \| `mono` | Sets `--if-font-body` and `--if-font-sans` (the legacy alias). |
| `typography.scale` | number 0.85–1.3 | Sets `--if-type-scale` multiplier. Clamped to range. (Currently parsed but not yet applied to type rules.) |
| `motion.intensity` | `off` \| `subtle` \| `default` \| `expressive` | Maps to durations: off→1ms, subtle→80/120/180, default→120/180/280, expressive→180/260/420. |
| `motion.curve` | `quart` \| `quint` \| `expo` | Sets `--if-ease-out-primary`. |
| `density` | `compact` (0.85) \| `default` (1) \| `airy` (1.15) \| number 0.7–1.4 | Sets `--if-density`. Clamped. |
| `voice` | string | Stored on `<html data-voice="…">`. Reserved for future storytelling layers. No styling effect on its own. |

**Resolution order:** `preset` is applied first (via `data-theme`), then `hue`, then per-token `palette` overrides; hue and palette overrides win over preset values. Omit `theme` entirely for the default look.

**Examples:**

```jsonc
// Just shift the hue, keep everything else default
{ "theme": { "hue": 30 } }

// Preset + hue combo (preset's structural choices, custom hue)
{ "theme": { "preset": "editorial", "hue": 280 } }

// Custom palette override (e.g., for a brand color)
{
  "theme": {
    "palette": { "accent": "oklch(54% 0.18 12)", "accent-hover": "oklch(60% 0.18 12)" }
  }
}

// Compact density + expressive motion (information-dense form, energetic feel)
{ "theme": { "density": "compact", "motion": { "intensity": "expressive" } } }
```
