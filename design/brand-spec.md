# Agent LCARS — console brand spec (dark scheme)

Source: `jlapenna/agent-lcars` → `apps/console/src/app/theme.ts`, `global.css`,
`fonts.ts`, and the [console design rules](DESIGN.md). Values below are the repo's own
palette anchors and dark ramp, not guesses.

One sentence: one near-black ground, one bright LCARS accent per destination,
flat square controls, and a single concentric elbow that frames the page.

## Logo

A four-point navigation star sits inside a tilted, segmented orbit. The broad
amber sweep and cool return arc borrow the curves and square cuts of the
console frame. Keep open space around the star so its silhouette holds at
16px. Use the [app icon](assets/icons/app-icon.svg) on the dark ground and
the [transparent mark](assets/icons/github-avatar.svg) for the GitHub avatar.
Both use the same geometry and colors. See the [export sizes](README.md).

## Core tokens

| token       | hex (repo) | OKLch (approx)          | repo name                 |
| ----------- | ---------- | ----------------------- | ------------------------- |
| `--bg`      | `#060709`  | `oklch(0.12 0.004 265)` | `--lcars-surface` dark-9  |
| `--surface` | `#08090c`  | `oklch(0.13 0.005 265)` | `--lcars-surface-raised`  |
| `--fg`      | `#eeeff2`  | `oklch(0.95 0.004 270)` | `--lcars-ink` gray-0      |
| `--muted`   | `#a5adc0`  | `oklch(0.75 0.025 265)` | `--lcars-ink-dim` dark-2  |
| `--border`  | `#212736`  | `oklch(0.27 0.025 265)` | `--lcars-hairline` dark-6 |
| `--accent`  | `#ff9f45`  | `oklch(0.79 0.15 62)`   | `--lcars-amber` (Bridge)  |

Destination accents: amber `#ff9f45` (Bridge), blue `#6c8fe0` (Inbox,
Shuttlebay), violet `#b15fc7` (Work, including Jobs), teal `#4fb8c4` (Agents, Sessions), gold
`#e0b84b` (Costs). Ink on accent `#06070a`.

Status (never a route accent): success `#4fae8c`, warning `#b98e19`,
failure `#d9694f`. Focus ring is always amber (`#ff9f45` orange-4 in dark,
`#bc5b00` orange-7 in light for >=3:1 WCAG contrast on `#f4f4f6`).

## Scales & tokens (`lcars-core.css` ↔ `global.css`)

- Spacing (4px base): `--space-1` (4px) through `--space-6` (32px); `--gutter-frame` (16px).
- Density: `--row-pad-y/x` (12px default, 8px under `[data-density="compact"]`), `--control-h` (36px), `--control-h-lg` (40px), `--control-h-sm` (28px), `--target-min` (44px).
- Type scale (`rem`): `--text-xs` (`0.6875rem`/11px), `--text-sm` (`0.75rem`/12px), `--text-md` (`0.8125rem`/13px), `--text-base` (`0.875rem`/14px), `--text-lg` (`1rem`/16px), `--text-xl` (`1.25rem`/20px), `--text-2xl` (`1.875rem`/30px), `--text-display` (`2.875rem`/46px); `tabular-nums` on all figures.
- Dividers & states: `--hairline-subtle` (65% hairline over ground for inner rows), `--surface-tint` / `--surface-tint-strong` (4% / 8% ink for hover/zebra states only), `--control-border` (`#7582a3` dark / `#66758f` light), `--motion-fast` (`120ms`), `--motion-flash` (`720ms`), `--disabled-opacity` (`0.5`).

## Type

- Display: `Antonio 500–700`, uppercase, tracked 0.04–0.06em — headings, eyebrows, rail labels only.
- Body: `IBM Plex Sans 400–600`.
- Mono: `IBM Plex Mono 400/500` — IDs, issue refs, figures.

## Rules observed

1. One ground. Regions separate by hairline, gutter or accent bar — never a second black.
2. Accent as block takes near-black ink; accent as text uses an 80% mix with white.
3. Use one full-strength primary control per context. Secondary controls mix 52% accent with the ground and use scheme-aware ink.
4. Radius 0 everywhere; the header elbow is the only structural curve. Its dimensions follow the viewport.
5. Panels carry a 6px square spine; the signal bar is blue 0–56%, violet 56–76%, gold 76–100%.
