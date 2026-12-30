# Lamplight (青灯伴读) — Design Guide

Design system as implemented in the code. Read this before changing UI, and
keep it in sync when you change tokens, components or layout.

Source of truth for tokens: `src/registry/foundation.css`,
`src/theme-flavors.css`, `src/registry/motion-tokens.ts`. App-level CSS lives
in `src/app.module.css` (CSS Modules, kebab-case files).

## Design principles

- **Quiet, paper-like reading surface.** Chrome is light and neutral; the
  document is the hero. Color is reserved for meaning (document type, accent,
  marks, status), never decoration.
- **Traditional Chinese palette meets modern desktop UI.** The six Inkstone
  flavors (`玄墨 / 宣纸 / 沧海 / 青瓷`, dimmed variants) are the identity; the
  neutral `auto` light/dark palette is the default.
- **Restrained depth.** Hairline borders, muted surfaces and soft shadows —
  floating layers (menus, dialogs, toolbars) get `--shadow-floating`, static
  cards `--shadow-resting`, never heavy drop shadows.
- **Chinese product copy, terse and human.** Labels and hints are short
  Chinese sentences; English is only in code, comments and keyboard names.
- **Explain the why in comments.** Non-obvious visual/interaction decisions
  carry a short comment on the rule or component.

## Tokens

All UI must use tokens from `foundation.css` instead of raw values where a
token exists.

### Color

Neutrals are `--neutral-0…11` mapped to semantic roles:

| Token | Role |
| --- | --- |
| `--background` | app canvas / reading pane |
| `--surface` | sidebar, header, results pane |
| `--surface-raised` | floating layers (menus, dialogs, tooltips) |
| `--surface-muted` | hover fills, inputs, chips |
| `--foreground` / `--text-secondary` / `--text-muted` | text hierarchy |
| `--border` / `--border-subtle` / `--border-strong` | hairlines |
| `--accent` / `--accent-strong` / `--accent-subtle` / `--accent-foreground` | interaction color |
| `--success` / `--warning` / `--danger` / `--info` | status (mapped from `--tone-*`) |
| `--tone-*` (teal, sky, orchid, violet, rose, amber, green) | categorical tints |

- Categorical tints are mixed with `color-mix(in oklab, …)` (see comment in
  `foundation.css`); document-type tab hues are raw RGB channels in
  `--tab-rgb` consumed by `rgb(var(--tab-rgb) / α)`.
- Accent choices: `data-accent` on `:root` (`neutral, violet, blue, green,
  amber, orange, coral, rose`), each with light/dark and matching
  `--control-*` fills.
- Appearance: `data-theme="light|dark"` plus optional `data-flavor` for the
  Inkstone themes (`src/theme.ts` `THEME_OPTIONS`, painted by
  `theme-flavors.css` which also overrides code syntax variables
  `--doc-code-*`).
- Native window chrome is a 44px hidden title bar drawn by `main.go`. The
  page reports its theme and appearance so the bar paints from the same
  `--surface`, text, border and accent tokens as the tab column and results
  pane (`theme.go` mirrors the token values); the window fallback background
  stays `light-dark(#f6f7f9, #101216)` until that first report.

### Typography

- App UI font: `--lp-font` stack (system UI + Chinese fallbacks) in
  `src/style.css`; scale follows `--mygo-text-scale` via body `font-size`.
- UI sizes are fixed small steps: 12px meta/labels, 13px controls and tab
  titles, 15–16px section/dialog titles (see `app.module.css`; registry uses
  `--text-xs…--text-5xl`).
- Reading surface (sanitized iframe, `DOC_CSS` in `src/markdown-doc.ts`):
  16px system font, line-height 1.78, article max-width 760px, padding
  48px 28px 96px, headings weight 650, muted blockquotes with 3px rule,
  code blocks on `--md-code-bg`. It owns its own light/dark palette (does not
  inherit app accent tokens).
- Headings track slightly tight (`-0.01em` to `-0.02em`); body stays at
  default tracking.

### Spacing, shape, elevation

- 4px-based spacing scale; app chrome uses 2/4/6/8/10/14px paddings, dialogs
  use the `--space-*` scale.
- Radii: tight controls 7–8px (tabs, inputs, menu items), floating layers
  10px (menus, toolbars), dialogs `--radius-surface` (2.125rem) / max width
  440px; registry controls use `--radius-control` (1.125rem) and
  `--radius-panel`.
- Shadows: `--shadow-resting`, `--shadow-raised`, `--shadow-floating`.
- Sidebar is 220px wide, tab column padded `6px 6px 52px` to clear the
  floating collapse toggle.

### Motion

Use `motionTokens` (`src/registry/motion-tokens.ts`) and `motion/react`
(aliased to `src/lib/motion-react.ts`; registry components must import
`motion/react`, not `framer-motion`):

- Durations: 120ms instant, 160ms fast, 240ms standard, 480ms considered.
- Eases: `enter` for appear, `exit` for leave, `standard` for color/hover,
  `inOut` for on-screen movement.
- Springs: `snappy` (press/toggle), `smooth` (panels/layout), `morph`
  (shape/width), `gentle`, `responsive`.
- Respect `prefers-reduced-motion`; CSS transitions in `app.module.css`
  switch to `none` under it and motion components check reduced motion.
- CSS-only transitions in app chrome are short (120–160ms).

## Visual language

- **Tabs** (`src/side-tab-item.tsx`, `.sideTab*` in `app.module.css`): 8px
  radius tinted slabs with a diagonal wash of the document type hue, hairline
  ring and top highlight. Active tab deepens the wash, bolds title, and gains
  a 2px left accent edge. Hues: web HTML blue, PDF coral, local HTML green,
  EPUB violet, start tab neutral gray. The close button is hidden until the
  tab is swiped left (wheel horizontal or pointer drag ≥24px); right-click
  menu and `Cmd/Ctrl+W` remain.
- **Selection toolbar**: compact floating pill-ish card (`--surface-raised`,
  1px border, 10px radius, `--shadow-floating`), shows a truncated quote then
  actions; the ask panel stacks a textarea above a quote row.
- **Results panel**: right column, min 280px / max 50vw, 1px left border,
  `--surface` background, 13px header with streaming dot; cards separate
  model output from notes, follow-up turns hang under a left rule.
- **Start view**: centered welcome (28px title, muted subtitle, action row,
  12px hint) with a muted uppercase-ish recent list of 8px-radius rows.
- **Marks**: `mark.lp-mark` uses the mark color at 24% (48% active) or an
  underline style via `:root[data-mark-style="underline"]`; highlight vs
  underline is a user setting.
- **Dialogs/settings**: centered overlay, 440px panel, `--surface-raised`,
  `--shadow-floating`, 24px padding, sticky header with title + description;
  settings uses a category sidebar and section cards.

## Component conventions

- Registry components live in `src/registry/components/<name>/` as
  `<name>.tsx` + `<name>.module.css`; they use only tokens, support
  keyboard/focus-visible states, and pass `aria-*` through.
- Button variants: `primary` (foreground fill), `secondary` (outlined
  surface), `ghost`, `danger`; sizes `sm|md|lg` from control-height tokens;
  press scale via motion `whileTap` (never CSS transform transitions).
- Inputs/textarea/select share label + hint/error slot pattern with
  animated message height; invalid state uses `aria-invalid` + `--danger`.
- Focus: pointer focus never shows a ring; `:focus-visible` shows a 2px
  accent outline (text fields use border/caret instead).
- Use `lucide-react` icons at 16px (stroke ~1.75) for actions.

## Layout map

- `main.go` native title bar (hidden titlebar, 44px, custom toolbar with
  address field, reader toggle, logo) + mygo WebView.
- React shell (`src/app.tsx`): header (address bar, actions) → main row:
  left sidebar tabs (`220px`, collapsible) + document area + resizable
  results column (`tab.splitWidth`, divider 5px hit area).
- Document area: HTML/EPUB/Markdown in a sandboxed iframe via `html-view.tsx`
  (`docFrame`), PDF via `pdf-view.tsx`; loading bar overlays top (2px
  accent), floating zoom/back-to-top controls, TOC panel, context menu.
- Overlays: dialogs, settings modal, history/anthology pages, confirm
  dialog, toasts/banners all rendered at app root with z-index 30–51.

## Accessibility & interaction

- All icon-only buttons need `title` and `aria-label`; menus use
  `role="menu"`/`menuitem` with arrow-key navigation and Escape returns
  focus.
- Text contrast should meet AA on tinted backgrounds; avoid accent text on
  `--accent-subtle` unless a tone token is designed for it.
- Interaction affordances: hover fills use `--surface-muted`; active states
  stay in place (no layout shift); destructive actions require a confirm
  dialog and use `--danger`.
- Respect the old-WebKit target (es2020, Safari 15-era); avoid newer CSS/JS
  APIs without a polyfill (`src/polyfills.ts`).
