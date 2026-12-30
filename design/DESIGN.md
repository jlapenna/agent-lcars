# Console design system

The console's look is a system, not a set of per-route decisions. It has come
apart several times — #1812, #1815, #1820, #1822, #1825 — always the same way:
a change fixes one route in that route's own terms, the next change fixes the
next route in _its_ own terms, and after a few rounds the header and the body
are painted different blacks and every destination has its own button.

Read this before changing `apps/console/src/app/global.css` or any route
shell. `apps/console/src/app/design-system-contract.test.ts` enforces most of
it, and each assertion there names the drift it exists to stop.

The layout target is [`design/fleet-console.html`](fleet-console.html)
at desktop, tablet and phone widths. It changes with the console, in the same
PR: see [`design/README.md`](README.md) for that rule and the
decisions the prototype records.

## The six rules

### 1. One ground

The whole console paints `--lcars-surface` and nothing else — header, page,
workspace, `<Card>`, panel. Separation between regions comes from a hairline,
a gutter, or an accent bar. **Never from a second, slightly different black.**

| token                              | use                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------- |
| `--lcars-surface`                  | the data plane; the one ground                                                      |
| `--lcars-surface-raised`           | genuinely floating chrome only: menus, popovers, sticky action bars, zebra striping |
| `--lcars-surface-tint` / `-strong` | state-only row hover / zebra tint (4% / 8% ink mixed into ground; never a region)   |
| `--lcars-hairline`                 | structural rules between regions                                                    |
| `--lcars-hairline-subtle`          | inner row dividers inside a single panel (65% hairline over ground)                 |
| `--lcars-control-border`           | field and quiet-control edges (`dark-3` 5.26:1 in dark; `gray-5` 4.24:1 in light)   |
| `--lcars-ink` / `--lcars-ink-dim`  | text on the surface                                                                 |
| `--lcars-ink-on-accent`            | text on a full-strength accent block (near-black, both schemes)                     |
| `--lcars-ink-on-muted`             | text on a 52% accent block (scheme-aware)                                           |
| `--lcars-focus`                    | amber focus ring (`orange-4` 9.88:1 in dark; `orange-7` 4.12:1 in light)            |

A rule that reaches for `var(--mantine-color-dark-9)` directly is a rule that
will not follow the color scheme and will drift the next time the ramp moves.

The scheme tokens must be declared at `:root[data-mantine-color-scheme='…']`,
matching Mantine's own specificity (0,2,0). A bare `[data-…]` selector scores
(0,1,0), loses to Mantine, and does nothing — silently. That was #1825.

Never use `light-dark()` here. Lightning CSS downlevels it into a form this
build never completes, and the property computes to two space-separated colors
— invalid, and invalid without an error.

### 2. One accent, and one signal bar

`ConsolePageShell` stamps the route's `data-accent`; one table in `global.css`
turns that into an inherited `--lcars-accent` that the header elbow, the active
rail pill, panel spines, and the route's buttons all read.

There is **one declaration site per destination**, not one per component per
route per breakpoint. Keep the table in sync with `CONSOLE_DESTINATIONS` in
`console-navigation.ts`.

The values are `theme.ts`'s own documented palette anchors. They are the light
end of each ramp, which is what lets near-black type sit on a full-strength
block and clear WCAG AA (5.1:1–10.7:1). Moving an accent onto a darker ramp
step breaks that — near-black on `violet-5` measures 2.4:1.

`theme.ts` overrides Mantine's color slots in place and defines no `cyan` or
`indigo`. Using one resolves to a stock Mantine hue outside the LCARS palette.

The six accents are also named individually (`--lcars-amber` …
`--lcars-gold`) for the few places that need a _specific_ colour rather than
the route's. Nothing outside that block may name a ramp step for an accent —
including a rule keyed on `[data-accent]`, which is how the header's segment
strip ended up five ramp steps behind the table it exists to preview.

Keep status colour separate from route accent. `--lcars-warning` means
"something is wrong here" on every destination and deliberately does **not**
follow `--lcars-accent`; so does the focus ring, because an indicator that
changes colour per destination is harder to find. A rule reaching for a raw
`yellow-6` cannot say which of the two it meant.

The header previews five destination colours in separate blocks. The Inbox
uses a continuous three-colour **signal bar** for its rail and action edges.
Its token, `--lcars-signal-stops`, is a bare stop
list, not a finished gradient, and that is load-bearing:

> A `var()` inside a custom property is substituted on the element the
> property is **declared** on, not on the element that finally uses it.

So baking `linear-gradient(var(--lcars-signal-direction, to right), …)` into a
`:root` token resolves the direction against `:root`, where it is never set,
and permanently takes the fallback — a use site setting `to bottom` has no
effect, silently. That shipped once (#1834) and rendered the Inbox's tall 6px
rail as three segments across its width. Orientation belongs at the use site,
spelled out.

### 3. Readable ink

An accent used as **text** is not the same value as an accent used as a
**block**. The palette anchors are the light end of each ramp — which is what
lets near-black type sit on a full-strength block, and what makes those same
values fail as ink on a light ground (orange links measured 3.03:1, gold
1.58:1). Use `--lcars-accent-ink` for accent-coloured text; it is an 80% accent mix
with white in dark (so violet stays readable on table stripes) and a darkened
mix in light.

`--lcars-ink-dim` is `gray-7`, not `gray-6`. gray-6 measured 4.37:1 on the
light ground and 3.74:1 on a tinted panel — under AA, on 416 nodes, which was
83% of every contrast failure in the console.

Contrast is not judgeable by eye here and should not be judged that way. Two
greys a shade apart look identical; a browser-default link looks like a link.
Measure the computed colour against the background actually behind it — see
"Verifying a change".

### 4. Flat controls

LCARS controls are flat areas of color. They are not lit objects: **no bevel,
no inner highlight, no gradient, no drop shadow.** A shadow with a vertical
offset is the tell.

Two strengths, both taking `--lcars-accent`:

- **primary** — full-strength accent block, near-black type. One per context:
  the thing the page is for.
- **secondary** — the same block at 52%, scheme-aware type. Everything else,
  including anything that repeats once per list row.

52% is the strongest mix where the type on it still clears AA against both
grounds for every accent in the table.

A momentary `:active` transform is _not_ a bevel — it exists only while the
pointer is down, so it reads as the control answering rather than as a raised
object catching light. Feedback is fine; standing depth is not.

Scope control rules by **position**, not by component class. The header's
utility slot is fed by different components on different routes; a rule keyed
on where a control is cannot be missed by the next component that lands there.

The header's utility slot reserves a non-shrinking command area. Commands
wrap as a group when the title needs another row; labels and the sole h1
remain fully readable. Its commands and the identity avatar share one height: `--lcars-control-h` from 64em, where the
icon-only menu trigger and the avatar are squares of that size, and
`--lcars-target-min` below 64em.

### 5. One elbow

The elbow — a broad rail turning through a concentric quarter-circle into a
thinner arm — is the page frame's device. It appears **once per page**, in the
header, enclosing everything else.

Inside the frame, a panel gets a **spine**: a flat, square-ended bar of the
route accent down its leading edge, at `--lcars-spine-width`. Blocks inside the
frame are bars; the curve belongs to the structure that encloses them.

From 64em the elbow is the full frame in
[`design/fleet-console.html`](fleet-console.html): a 152px rail down
the leading edge (`.lcars-rail-head` and `.lcars-rail-body`, rendered by
`ConsoleAppShell`) whose head turns through a concentric knee into the header's
arm. It is still one elbow; it encloses the workspace from the side as well as
from above. The rail's blocks carry the fleet readouts (fleet online, queue
depth, tokens and merges over the last day, the date) and the header carries
the live status and identity (the initials avatar alone; the login is the
avatar's accessible name and tooltip, and Settings shows it with the grant list); all come from `/api/console/shell-readouts`,
and a figure that could not be read shows as `—`, never as zero.

For the same reason the theme sets `defaultRadius: 0`. Buttons, inputs, tags,
nav modules, cards and panels are all square. A rounded card inside a square
workspace frame carrying a square spine is three corner treatments on one
block.

### 6. One frame

What each destination shows, and where a thing can be opened, is owned by
[`docs/console-information-architecture.md`](../docs/console-information-architecture.md).
This rule covers the frame those destinations share.

Every destination, Work Home included, draws the same header, elbow rail and
destination rail; no route replaces or restates them. Work Home's queues and
repository choice sit in its workspace toolbar, under the shared Work
sub-navigation. A single column holds the action list or repository overview.
A focused task uses the workspace width: its Back link, repository and title
share the leading edge. When the task workspace is at least 72rem wide, show
the conversation beside a 20–24rem status panel holding the current update,
actions, contextual starts and delivery evidence. The conversation takes the
remaining width; constrain prose to 72ch, not the whole workspace, so code,
tables and presentation surfaces can use the wider column.
The conversation is one chronological column at every viewport width. Stack
each human turn above its agent reply; never turn messages into columns to
fill spare space.
Keep the status panel's actions reachable while reading, without trapping a
tall panel or covering the conversation. Below that width, put status and
actions before the conversation in one column, with document scrolling and
no tall sticky summary. Interactive screens and presentation surfaces keep
the conversation column's width rather than being squeezed into the status
panel; an interactive exchange may span the workspace before its history.
Enduring Work regions (request, current update, actions and delivery stages)
use the shared ground and Work destination tokens, including accent ink and
hairlines. Periwinkle-derived local palettes and permanent panel tints are
not a second Work theme. Use state tint only for hover, selection or an
active control. Reserve accent color for the next action and status. Keep
long conversations readable and actions within reach. The 72ch prose measure
also applies to Full details, Inbox and session conversations; code, tables
and presentations keep their own available width.

Below 48em, fold Work's secondary pages and its queue/repository controls
behind separate labeled disclosures. Their closed labels name the current
page and scope. New work remains available as the first action in the shared
three-dot menu; it is not a standalone phone header button. From 48em up,
keep New work, the navigation and selectors directly visible.

Human form replies show the question, chosen action and readable field
values across Work, Full details, Inbox Recent messages and Sessions Latest,
never the serialized answer envelope. Keep unrecognized payloads as authored
and retain the original data under **Original reply** in Full details. Leave
original session transcripts intact. Long tasks first
open at their latest round; explicit links and a saved per-task reading
position take precedence. An outstanding decision keeps its question and
actions as the entry point. Refreshes and new rounds never force a reader to
leave earlier history. The messages remain one chronological column.

The three-line current-update preview has **Show full update** and **Show
less** controls. Expand the text in place, including qualifications and
missing verification. A taller expanded status panel scrolls with the page.

**Work forms belong in dialogs.** Open creation, reply, follow-up and edit
fields only on request. Keep the action that opens each dialog visible,
focus its first field and return focus to the action on dismissal. An agent's
[interactive screen](../docs/work-interactions.md#interactive-screens) or
[presentation surface](../docs/work-interactions.md#public-update-content) is
the exception: it is the current exchange, so it shows in place.

**New work takes the full view.** Its dialog fills the viewport at every
width, so creation can grow without crowding the page it opened from. Title,
close action and form share one centered reading column, and the description
gets the height. Reply, follow-up and edit dialogs stay centered over their
context.

Every primary destination puts its content in `ConsoleWorkspace`. The frame
owns the ground, the edge, the warning band and the toolbar band; a route
decides only how information is arranged inside it, by naming one of the
frame's variants (`list`, `detail`, `split`, `fixed`, `message`), never a class
of its own.

Route-specific rules may not restate the frame's appearance. When three routes
each carried their own copy of the warning band, they drifted. Rules in
`global.css` name a primitive or a thing, never a destination; the naming rule
is in the information architecture's "One scaffold".

This covers more than the primary destinations. Sub-routes use the same frame as
their parent (`/work/schedules` uses the `list` variant; the work item page,
at either of its two addresses, and the session drill-down use the `detail`
variant, with each section an `OpsPanel`),
and the message
states — loading, not found, the error boundary — use `ConsoleMessage`, which
is the `message` variant with a panel spine. Anything rendering its content as bare
text on the page ground is a bug, not a simpler case: it reads as an unstyled
fragment under an otherwise complete LCARS header.

The header offers `New work` by one rule on every page: a Developer page, and a
signed-in principal holding the `work.operator` scope. Pages do not opt in or
out, including Settings and detail pages, so the header's commands match across
them. Diagnostics pages never offer it. Below 48em (768px), New work is the
first action in the existing three-dot menu and the standalone header button
is hidden. At 48em and above, retain the visible header button and omit the
menu action. Both open the same full-viewport dialog. Close the menu before
opening the dialog and return focus to the three-dot trigger when the
menu-launched dialog is dismissed. On a page filtered to a repository,
`New work` preselects that repository; repository and source context survive
either entry point. The modal submits through the same native Work procedure
and grant checks as every other Work client.

## Token scales (spacing, density, type, focus, motion)

`design/lcars-core.css` and `apps/console/src/app/global.css` mirror the same
foundational token scales (with one prototype difference noted below):

- **Spacing (4px base)**: `--lcars-space-1` (`4px`), `--lcars-space-2` (`8px`),
  `--lcars-space-3` (`12px`), `--lcars-space-4` (`16px`, also the frame gutter),
  `--lcars-space-5` (`24px`), `--lcars-space-6` (`32px`).
- **Density and targets**: `--lcars-row-pad-y` (`12px` default; `4px` /
  `--lcars-space-1` under `[data-density="compact"]` in `global.css`, `8px` /
  `--space-2` in the `design/lcars-core.css` prototype) and `--lcars-row-pad-x`
  (`12px` default; `8px` / `--lcars-space-2` under `[data-density="compact"]`),
  `--lcars-control-h` (`36px`),
  `--lcars-control-h-lg` (`40px`), `--lcars-control-h-sm` (`28px`), and
  `--lcars-target-min` (`44px` on touch/below `64em`).
- **Typography and tabular figures**: eight `rem` steps from `--lcars-text-xs`
  (`0.6875rem` / `11px`) through `--lcars-text-display` (`2.875rem` / `46px`) so
  user browser font-size settings scale text, line heights `--lcars-leading-flat`
  (`1`) to `--lcars-leading-body` (`1.5`), Antonio tracking
  `--lcars-tracking-display` (`0.04em`), `--lcars-tracking-eyebrow` (`0.06em`),
  `--lcars-tracking-figure` (`-0.01em`), and `tabular-nums` on numeric readouts,
  timestamps, token counts, and costs.
- **Scheme-aware amber focus ring**: `:focus-visible` uses
  `outline: var(--lcars-focus-width) solid var(--lcars-focus)` (`2px` width,
  `2px` offset). `--lcars-focus` stays LCARS amber in both schemes — `orange-4`
  (`#ff9f45`, 9.88:1) in dark and `orange-7` (`#bc5b00`, 4.12:1) in light —
  so it clears WCAG 3:1 non-text contrast on `#f4f4f6` (`orange-4` measured
  1.86:1 on light).
- **Subtle dividers and state tints**: `--lcars-hairline-subtle` (65% hairline
  mixed into ground) separates rows inside a panel while `--lcars-hairline`
  frames regions. `--lcars-surface-tint` (4% ink) and
  `--lcars-surface-tint-strong` (8% ink) are state-only tints for row hover and
  zebra striping, never a panel or header ground.
- **Motion and disabled state**: `--lcars-motion-fast` (`120ms`, matching the
  nav-wait threshold), `--lcars-motion-flash` (`720ms`), and
  `--lcars-disabled-opacity` (`0.5`).

## Shared header and body layout

`ConsoleAppShell` owns the transition from header to content. The body has a
16px vertical gutter on every route, including detail and message states. On
desktop its leading edge aligns with the title and navigation, using the same
frame inset token. Phones use 16px side insets to preserve reading width. Do
not cancel these with negative margins or route-specific header offsets.

At 1024px and above the header and the content share the column beside the
elbow rail. The header stacks the arm, the title row (title, subtitle, global
actions), the signal bar, and the destination rail of square modules, each
labelled with its rail position. Between 768px and 1024px the header keeps the
compact elbow and has two rows: title and global actions first, then the
destination rail. The frame reserves clearance below the elbow arm
and grows with the rail if navigation wraps. Never restore a fixed desktop
height or place navigation beside the title: long session titles and refresh
metadata must not squeeze each other out of the frame.

The shared header shows the full meaningful route or detail title in its
sole h1, without ellipsis, line clamping or a tooltip-only substitute. Let
titles wrap and the header grow at 320, 390, 768, 820, 1024 and 1280px; reserve
space for commands without clipping either area. On narrow layouts, place
the complete freshness state and time on a full-width line below the title
and command row. Never shorten away the time or its Pacific zone. Long
detail titles stay readable in normal flow, including at short heights;
a tall header scrolls with the page rather than obscuring the workspace.
Use one banner for the header and a named complementary rail/readout region,
with one main landmark and the existing destination navigation and skip link.

The rail names the active workspace and numbers its modules from 01. A
separate, outlined link at the trailing edge switches workspaces. Developer
shows Work, Inbox, Sessions and Artifacts. Diagnostics shows Bridge, Agents, Shuttlebay
and Costs. Only Diagnostics shows runner and token blocks, including in the
compact strip. Settings opens from the console menu. A destination with sub-pages (Work: Home, Items, Workflows,
Schedules, Jobs, Issue sources, Performance) opens each with one sub-navigation row above its
workspace: square segment modules at the 52% accent, the current one at full
accent, while the rail keeps the destination current. The row wraps rather
than scrolls, and below 1024px each module is a 44px target.

Below 768px the top row contains the title/live-status block, Refresh and one
three-dot trigger. New work is the first menu action for an authorized Developer
viewer, giving its former header width to the title.
Navigation is in the utility menu. Routes without utilities keep their active
destination link.
Utility variants use `console-utilities--desktop` and
`console-utilities--mobile`; their visibility and horizontal alignment belong
to the shared slot, never a list of route names. Tablet widths use compact
utilities while retaining the full rail. Local item actions stay in the body
or the existing overflow menu.

A client navigation keeps the current page on screen until the destination is
ready; it never swaps in a skeleton or a generic frame (`NavSuspense`, no root
`loading.tsx`). Once any in-app navigation outlasts 120 ms, the bottom-edge LCARS progress bar
sweeps across the viewport on a dark backing track (clear of the top elbow arm;
steady full-width under reduced motion), the 5-segment header signal bar pulses
below the title, and `ConsoleLiveStatus` flips to `■ Loading` in lockstep, so
scrolled list rows and detail links signal transitions just as clearly as the
rail. In addition,
a clicked rail pill flashes between full and resting signal (held lit under
reduced motion), a linked summary readout heading holds a steady full-signal
highlight, and the phone utility menu's trigger shows its loading state. Hard
loads still stream page skeletons.

The required E2E lane consumes `mobile-header-every-page.spec.ts`, which checks
actual control bounds, elbow clearance, body inset, and document overflow
across destinations and detail views at phone, tablet, and desktop widths.

## Readable controls and evidence

- Warning text, count, preview, Details and expanded content use scheme-aware
  warning **ink** at 4.5:1 or better on the actual ground. Keep the warning
  block hue for the spine. Inbox scope uses dim ink. Focus always uses the
  shared scheme-aware amber token and geometry, including Jobs rows and tabs.
- Underline inline navigation persistently in prose and metadata. Table title
  links retain their existing row treatment; do not turn metadata into buttons.
- Below 64em and for coarse pointers, real buttons, selects, segmented labels
  and checkbox/radio labels have at least 44px targets. Density changes row
  padding independently. Long Jobs source actions and Settings notification
  labels wrap at natural height within their available width.
- Give the **actual overflowing element** for code, tables and graphs a
  keyboard focus stop, visible shared ring and useful accessible name. Add
  a concise sideways-scroll hint only while content extends. Avoid focusable
  outer wrappers around inaccessible nested scrollers. Preserve semantic code
  and tables, arrow scrolling and the prose measure; never hide page overflow.
- Ledger identity references and repository badges wrap within their cell.
  Wide tables retain a realistic minimum width in their own scroller; paired
  ledgers stack when each lacks room. Align corresponding quantity headings
  and cells right with tabular figures; explanatory coverage stays prose.
- Display operator-facing timestamps in America/Los_Angeles with PST/PDT,
  retaining the exact instant in `time[datetime]` or the Event log. Accounting
  windows and cron expressions keep their declared zone and precision.
- Name informative graphics with a valid image role, or hide them when adjacent
  text supplies the same information. Lists use valid native list semantics.
- Credentials distinguishes Loading registry, empty data, denied access and
  unavailable data. Refresh failures retain previously read metadata; only
  dependent operations become unavailable. Generic route errors say the view
  could not load, keep Retry and an identifier, and name no speculative cause.

Issue sources uses a consistent identity/actions grid: source reference,
title, state, repository and related Work occupy the identity area; session
choice and **Run source** occupy an aligned action area. Run source is the
direct admission primary. **New work draft** is a secondary, editable start
with its source retained, never a competing direct Run control. Stack the
action area deliberately on phones and retain grants, admission checks and
agent/fresh-session choices. Refresh never dispatches.

## The trap: variables you cannot win

`MantineProvider` generates a `<style>` block from the theme **at runtime** and
appends it to `<head>` — after every static stylesheet, at the same
specificity. Any `--mantine-*` variable it emits therefore beats whatever
`global.css` says, silently, with no error and often no visible symptom.

This has caused three separate bugs:

| variable                                    | injected from        | what broke                                               |
| ------------------------------------------- | -------------------- | -------------------------------------------------------- |
| `--mantine-color-body`                      | `theme.white`        | light mode rendered on two grounds (#1836)               |
| `--mantine-color-anchor`                    | `theme.primaryColor` | every `<Anchor>` was orange-6 at 3.03:1 on light (#1843) |
| _(and before those)_ `--mantine-color-body` | —                    | the dark-mode re-anchor never applied at all (#1825)     |

Note the first and third are the same variable failing for two _different_
reasons — specificity in dark, runtime injection in light. That is why fixing
one did not fix the other.

**How to tell.** If a `--mantine-*` variable does not compute to what this file
says, list the rules that declare it in the browser rather than reasoning about
the cascade:

```js
[...document.styleSheets]
  .flatMap((ss) => [...ss.cssRules])
  .filter((r) => r.style?.getPropertyValue('--mantine-color-body'))
  .map((r) => ({
    sel: r.selectorText,
    val: r.style.getPropertyValue('--mantine-color-body'),
  }));
```

An entry whose sheet has no `href` is the injected block.

**What to do about it.** Two options, in order of preference:

1. **Derive from the same source it does.** If the injection sets the value
   from `theme.white`, define the token as `var(--mantine-color-white)` — then
   the two cannot disagree, whatever the theme says. This is how the light
   ground is defined.
2. **Style the element, not the variable.** A real declaration on a real
   selector (`.mantine-Anchor-root { color: … }`) competes only with Mantine's
   own component rule, which is in the static sheet and therefore earlier. This
   is how `<Anchor>` is coloured.

Restating the variable more loudly is not an option. It will lose again.

## Verifying a change

`test`, `lint` and `typecheck` cover the contract test and the component
behaviour. For anything visual, the useful loop is the saved production session
(see the `verifying-console-session` skill): render the real routes with a
local `global.css` swapped in for the deployed CSS chunk, at
320/390/768/1024/1280px in both colour schemes. The 1024px case matters — the
header overflowed it on production for months (#1830) because the e2e suite
checked 320/390/768 and then jumped to the 1280px default.

**Screenshots are for judging whether it looks right, not whether it is
right.** Every bug in the #1825/#1834/#1836/#1843 sequence was invisible on
screen: `#f4f4f6` beside `#eeeff2` reads as one colour, a browser-default link
looks like a link, and a 6px-wide horizontal gradient looks like a solid line.
They surfaced only by reading computed values against the rules. Prefer an
audit that walks the DOM and reports violations over a screenshot you inspect.

Two traps when writing that audit, both of which produced confidently wrong
numbers here:

- Computed backgrounds come back in **two serialisations**: `rgb(r g b)` on
  0-255, and `color(srgb r g b)` on **0-1** whenever the value came from
  `color-mix()`. Parsing the second as 0-255 makes every tinted surface look
  near-black and manufactures contrast failures.
- If a test sets the colour scheme by cookie, **assert the scheme it is
  actually in** before measuring. A mis-scoped cookie silently makes every
  "light" case a second dark-mode run that passes for the wrong reason.
- **Composite translucent backgrounds** before comparing against them. A
  blockquote tinted `rgba(96,112,138,0.07)` is 7% grey over whatever is under
  it; treating any non-zero alpha as opaque compares text against solid grey-6
  and invents failures. Walk up the ancestors accumulating layers until one is
  actually opaque, then composite back down.

And when a new assertion is added, check that it **fails without its fix**
before trusting it. Three of the guards in this system passed against the
unfixed code on their first draft.
