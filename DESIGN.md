# Foreman Design System — Forge Studio

## 1. Visual Philosophy & Atmosphere
Foreman is an autonomous software engineering control room. Its interface blends **Linear's precision dark craft**, **Raycast's command-palette clarity**, and **Claude/Cursor's warm editorial restraint**.

- **Warm-neutral foundations, never cold blue-black or sterile glare.**
- **Signature brand identity:** Forge Terracotta (`#f07441` dark / `#d45520` light), aligned with Foreman's forge emblem, reserved strictly for primary actions, active focus, and live progress.
- **Hairline structure over heavy nested boxes:** `1px` low-opacity borders, subtle top specular highlights in dark mode, whisper-soft elevation in light mode.
- **Instrument-grade data legibility:** Every cost, count, duration, and timestamp uses tabular monospace (`font-variant-numeric: tabular-nums`).

## 2. Color Tokens

### Obsidian Forge (Dark — Default)
| Token | Value | Role |
|---|---|---|
| `--bg` | `#09090b` | Deep obsidian canvas |
| `--side` | `#0e0f12` | Navigation sidebar & topbar backdrop |
| `--surface` | `#131418` | Primary cards & panels |
| `--raised` | `#1b1d24` | Chips, active pills, inset strips, code surfaces |
| `--hover` | `#23262f` | Interactive hover fill |
| `--ink` | `#f5f5f7` | Primary headings & high-contrast body |
| `--ink-2` | `#c7cbd4` | Secondary readable copy |
| `--muted` | `#848a98` | Metadata, timestamps, labels |
| `--line` | `rgba(255, 255, 255, 0.08)` | Hairline dividers |
| `--line-strong` | `rgba(255, 255, 255, 0.15)` | Interactive borders |
| `--accent` | `#f07441` | Forge terracotta primary CTA & active focus |
| `--accent-2` | `#f59e0b` | Forge ember highlight |

### Warm Studio (Light)
| Token | Value | Role |
|---|---|---|
| `--bg` | `#f7f6f2` | Warm stone studio canvas |
| `--side` | `#f0efe9` | Warm sidebar & topbar |
| `--surface` | `#ffffff` | Lifted paper panels |
| `--raised` | `#f3f2ec` | Inset chips, pill tracks, code blocks |
| `--hover` | `#eae8e0` | Interactive hover fill |
| `--ink` | `#181715` | Warm charcoal ink |
| `--ink-2` | `#43413d` | Secondary body copy |
| `--muted` | `#747068` | Metadata & labels |
| `--line` | `rgba(24, 23, 21, 0.09)` | Hairline borders |
| `--line-strong` | `rgba(24, 23, 21, 0.17)` | Input & button outlines |
| `--accent` | `#d45520` | Burnt terracotta primary accent |
| `--accent-2` | `#e67e22` | Warm amber accent |

### Semantic Status Palette
- **Live / Working (`--running`):** Forge terracotta (`#f07441` / `#d45520`) with subtle pulse ring
- **In Review (`--review`):** Sky (`#38bdf8` / `#0284c7`)
- **Done / Ready / Pass (`--ok`):** Emerald (`#34d399` / `#15803d`)
- **Merged (`--merged`):** Calm violet (`#a78bfa` / `#7c3aed`)
- **Question / Approval (`--ask`):** Orchid (`#e879f9` / `#a21caf`)
- **Warning / Outbound Pending (`--warn`):** Amber (`#fbbf24` / `#b45309`)
- **Failed / Stop (`--bad`):** Coral red (`#f87171` / `#dc2626`)

## 3. Typography
- **UI Sans:** `"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif`
- **Feature Settings:** `font-feature-settings: "calt", "kern", "liga", "ss03"`
- **Monospace:** `"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace`
- **Scale:**
  - Page / Ticket Hero `h1`: `21px`, weight `650`, tracking `-0.025em`
  - Panel Heading `h2/h3`: `14px`, weight `600`, tracking `-0.015em`
  - Body: `13px`, line-height `1.55`
  - Micro Labels / Uppercase Eyebrows: `10.5px`, weight `600`, tracking `0.06em`

## 4. Layout & Interaction Principles
- **Zero broken light mode:** Never hardcode dark-only hex colors; every badge, card, and input uses semantic CSS tokens.
- **Clear status-tinted hero:** Run detail header carries a subtle top accent line reflecting the run's live status, paired with an inset 4-cell metrics bar and a 5-stage pipeline track.
- **Uncluttered controls:** One primary action per region; secondary actions stay ghost/neutral; destructive actions stay clearly separated.
- **Theme switcher & keyboard speed:** Instant dark/light toggle in the topbar (`localStorage` persisted) and `/` shortcut to jump to run search.
- **Graceful responsive behavior:** Horizontally scrollable tab bars, adaptive console rows, and clean mobile split-view transitions.
- **Today first:** The home page answers what needs you, what is running and how it is going. Lists stay compact and open one item at a time.
- **Analytics:** Figures first, then one section per question. CodeRabbit and other reviewers get separate charts because their labels differ. Every chart has a tooltip and a table. A missing figure says "None yet", never 0.
- **One count:** The Today badge, page title and sidebar button all use the same "needs you" number.
