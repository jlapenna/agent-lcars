import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { theme } from './theme';

// See page-shell-contract.test.ts for why this resolves its own directory
// with fileURLToPath rather than `new URL('.', import.meta.url)`.
const APP_DIRECTORY = dirname(fileURLToPath(import.meta.url));

function source(name: string): string {
  return readFileSync(join(APP_DIRECTORY, name), 'utf8');
}

/** Every component file under the app directory, tests excluded. */
function componentFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return componentFiles(path);
    return entry.name.endsWith('.tsx') && !entry.name.includes('.test.')
      ? [path]
      : [];
  });
}

/** Every CSS module under the app directory. */
function cssModuleFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return cssModuleFiles(path);
    return entry.name.endsWith('.module.css') ? [path] : [];
  });
}

/** The end of the `{...}` expression opening at `start`, skipping strings. */
function expressionEnd(source: string, start: number): number {
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === '"' || char === "'" || char === '`') {
      index = source.indexOf(char, index + 1);
      if (index < 0) return source.length;
      continue;
    }
    if (char === '{') depth++;
    if (char === '}' && --depth === 0) return index;
  }
  return source.length;
}

/**
 * The static class tokens a component writes: `className="a b"`, every
 * string literal inside `className={...}` and `classNames={{...}}`, and the
 * static parts of template literals there. A token cut off by an
 * interpolation (`x--${state}`) is the prefix up to it.
 */
function classTokens(source: string): string[] {
  const literals: string[] = [];
  for (const match of source.matchAll(/\bclassNames?=/g)) {
    const start = (match.index ?? 0) + match[0].length;
    if (source[start] === '"') {
      literals.push(source.slice(start + 1, source.indexOf('"', start + 1)));
      continue;
    }
    if (source[start] !== '{') continue;
    const expression = source.slice(start, expressionEnd(source, start) + 1);
    for (const literal of expression.matchAll(
      /'([^']*)'|"([^"]*)"|`([^`]*)`/g,
    )) {
      const text = literal[1] ?? literal[2] ?? literal[3] ?? '';
      // A template literal's interpolations are not class names.
      literals.push(text.replace(/\$\{[^}]*\}[\w-]*/g, ' '));
    }
  }
  return literals
    .flatMap((literal) => literal.split(/\s+/))
    .filter((token) => /^-?[_a-zA-Z][\w-]*$/.test(token));
}

/** Every TypeScript source under the app directory, tests excluded. */
function appSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return appSourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')
      ? [path]
      : [];
  });
}

/** The attribute text of each `<name ...>` opening tag, read to its real
 * end: `>` inside a `{...}` expression or a string does not close it. */
function jsxOpenings(source: string, name: string): string[] {
  const openings: string[] = [];
  for (const match of source.matchAll(new RegExp(`<${name}\\b`, 'g'))) {
    const start = (match.index ?? 0) + match[0].length;
    let index = start;
    while (index < source.length && source[index] !== '>') {
      const char = source[index];
      if (char === '{') index = expressionEnd(source, index);
      else if (char === '"' || char === "'") {
        index = source.indexOf(char, index + 1);
      }
      index++;
    }
    openings.push(source.slice(start, index));
  }
  return openings;
}

/** An attribute's value: a string literal as written, or the source of its
 * `{...}` expression with whitespace collapsed. */
function attributeExpression(
  opening: string,
  attribute: string,
): string | undefined {
  const match = new RegExp(`\\b${attribute}=`).exec(opening);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  if (opening[start] !== '{') {
    return opening.slice(start).match(/^(?:'[^']*'|"[^"]*")/)?.[0];
  }
  return opening
    .slice(start + 1, expressionEnd(opening, start))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Each `const NAME ... = { ... }` object literal: its name and body. */
function objectLiterals(source: string): { name: string; body: string }[] {
  return [...source.matchAll(/\bconst\s+(\w+)\b[^=]*=\s*\{/g)].map((match) => {
    const open = (match.index ?? 0) + match[0].length - 1;
    return {
      name: match[1],
      body: source.slice(open + 1, expressionEnd(source, open)),
    };
  });
}

/** The values of an object literal body's top-level properties. */
function topLevelValues(body: string): string[] {
  const values: string[] = [];
  let depth = 0;
  let entry = '';
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (char === "'" || char === '"' || char === '`') {
      const end = body.indexOf(char, index + 1);
      entry += body.slice(index, end + 1);
      index = end;
      continue;
    }
    if ('{[('.includes(char)) depth++;
    if ('}])'.includes(char)) depth--;
    if (char === ',' && depth === 0) {
      values.push(entry);
      entry = '';
      continue;
    }
    entry += char;
  }
  values.push(entry);
  return values
    .map((part) => part.replace(/\/\/.*$/gm, '').trim())
    .filter(Boolean)
    .map((part) => part.slice(part.indexOf(':') + 1).trim());
}

const GLOBAL_CSS = source('global.css');

/** Declarations only, with comments stripped: the prose in this stylesheet
 * legitimately quotes the very patterns these rules forbid. */
const RULES = GLOBAL_CSS.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * The console's look is a system, not a set of per-route decisions, and it
 * has drifted back apart several times (#1812, #1815, #1820, #1825) because
 * nothing failed when a route restated a color, a surface, or a control in
 * its own terms. These assertions are that failure: each one names a rule of
 * the system and the drift it is there to stop.
 */
describe('LCARS design system contract', () => {
  describe('one ground', () => {
    it('resolves the scheme surfaces at Mantine’s own specificity', () => {
      // Mantine defines these variables on `:root[data-mantine-color-scheme]`
      // (0,2,0). The bare attribute selector this file used until #1825
      // scores (0,1,0) and lost every declaration silently, leaving the page
      // on dark-7 while the shells sat on dark-9.
      for (const scheme of ['dark', 'light']) {
        expect(RULES).toContain(`:root[data-mantine-color-scheme='${scheme}']`);
      }
      expect(RULES).not.toMatch(
        /^\[data-mantine-color-scheme='(dark|light)'\] \{/m,
      );
    });

    it('paints surfaces and ink from the tokens, never a raw ramp step', () => {
      // Every surface and every body ink in the file must come from a token.
      // A raw ramp step is how a second, near-identical black gets into the
      // app - the exact complaint that started this: "different header vs
      // body background colors". `color` counts too: a route that restates
      // its own ink is a route that will not follow the colour scheme.
      const rawRampSurfaces = [
        ...RULES.matchAll(/(?:background(?:-color)?|color):[^;]*;/g),
      ]
        .map((match) => match[0])
        .filter((declaration) =>
          /var\(--mantine-color-(dark-[6789]|gray-[01])\)/.test(declaration),
        );

      expect(rawRampSurfaces).toEqual([]);
    });

    it('anchors the light ground on the value Mantine will force anyway', () => {
      // MantineProvider injects a runtime <style> derived from `theme.white`
      // setting `--mantine-color-body` for the LIGHT scheme only, after every
      // static stylesheet - so this file cannot win that declaration no
      // matter what it says (#1836). Defining the light ground as the same
      // source means the two cannot disagree. Anchoring it on `gray-0`
      // instead left the page on #f4f4f6 and every panel on #eeeff2.
      const light = RULES.match(
        /:root\[data-mantine-color-scheme='light'\] \{([^}]*)\}/,
      );

      expect(light).not.toBeNull();
      expect(light?.[1]).toContain(
        '--lcars-surface: var(--mantine-color-white)',
      );
    });
  });

  describe('flat controls', () => {
    it('gives no control a lit-from-above bevel or drop shadow', () => {
      // LCARS controls are areas of color, not raised objects. A shadow with
      // a vertical offset - `inset 0 -3px` on the nav pills, `inset 0 -2px`
      // on the header actions - is what read as the "3D aspect" the show
      // never had (#1826). A purely horizontal inset (an accent spine) and a
      // zero-offset ring (a signal halo) are not shadows and stay allowed.
      const verticalShadows = [...RULES.matchAll(/box-shadow:[^;]*;/g)]
        .map((match) => match[0].replace(/\s+/g, ' '))
        .filter((declaration) =>
          /(?:inset\s+)?-?[\d.]+px\s+-?(?!0(?:px)?\b)[\d.]+px/.test(
            declaration,
          ),
        );

      expect(verticalShadows).toEqual([]);
    });

    it('has no gradient standing in for a lit surface', () => {
      // The header elbow and the inbox signal bars are built from gradients
      // as flat color stops; a *radial* highlight or a soft vertical fade on
      // a control is the thing being excluded here.
      expect(RULES).not.toMatch(/linear-gradient\([^)]*rgba?\(/);
    });
  });

  describe('one accent per page', () => {
    it('declares each destination accent exactly once', () => {
      // Before #1825 the desktop and mobile header blocks each restated all
      // seven routes with `!important`, and had already drifted apart from
      // the rail's own table.
      // The table is the set of *bare* `[data-accent='x']` rules. Compound
      // selectors like `.lcars-header-bar-segment[data-accent='amber']` are
      // consumers of an accent, not declarations of one.
      const table = [
        ...RULES.matchAll(/(^|\n)\[data-accent='(\w+)'\] \{([^}]*)\}/g),
      ];
      const declarations = [...RULES.matchAll(/--lcars-accent:/g)];

      // The table, plus the single documented `:root` default that covers
      // anything rendered outside a route's page shell.
      expect(declarations).toHaveLength(table.length + 1);
      expect(RULES).toMatch(
        /:root \{[^}]*--lcars-accent: var\(--lcars-amber\);/,
      );
      for (const rule of table) {
        expect(rule[3]).toContain('--lcars-accent:');
      }
      expect(table.map((match) => match[2])).toEqual([
        'amber',
        'blue',
        'periwinkle',
        'violet',
        'teal',
        'gold',
      ]);
    });

    it('never hardcodes a route accent in a per-route selector', () => {
      expect(RULES).not.toMatch(/--lcars-header-accent/);
      expect(RULES).not.toMatch(/\.console-header\[data-current='\w+'\] \{/);
    });

    it('lets no [data-accent] rule restate a colour', () => {
      // The header's segment strip did exactly this - five accents spelled as
      // ramp steps - and had already fallen out of sync with the table by the
      // time anyone looked (#1829 moved the table onto the palette anchors;
      // the strip stayed behind). Anything keyed on `data-accent` gets its
      // colour from the token or not at all.
      const restated = [
        ...RULES.matchAll(/[^{}]*\[data-accent=[^{}]*\{[^}]*\}/g),
      ]
        .map((match) => match[0])
        .filter((rule) => /var\(--mantine-color-/.test(rule));

      expect(restated).toEqual([]);
    });

    it('defines the signal bar once and names its colours', () => {
      // Four hand-rolled copies with their own hues, stop percentages and
      // radii, none of which agreed.
      const definitions = [...RULES.matchAll(/--lcars-signal-stops:/g)];
      expect(definitions).toHaveLength(1);

      const gradients = [...RULES.matchAll(/linear-gradient\([^;]*;/g)]
        .map((match) => match[0])
        .filter((gradient) => /var\(--mantine-color-/.test(gradient));

      expect(gradients).toEqual([]);
    });

    it('keeps the signal bar a stop list, not a finished gradient', () => {
      // A `var()` inside a custom property is substituted on the element the
      // property is DECLARED on. A gradient baked into a `:root` token
      // therefore resolves any direction placeholder against `:root` and
      // permanently takes its fallback, so a use site cannot reorient it -
      // which silently rendered the Inbox's vertical rail horizontally
      // (Codex review on #1834). Keeping the token a bare stop list makes
      // that mistake unexpressible.
      const [declaration] = [
        ...RULES.matchAll(/--lcars-signal-stops:[^;]*;/g),
      ].map((match) => match[0]);

      expect(declaration).toBeDefined();
      expect(declaration).not.toContain('gradient');
      expect(declaration).not.toContain('to right');
      expect(declaration).not.toContain('to bottom');

      // ...and every consumer states its own orientation.
      const consumers = [
        ...RULES.matchAll(
          /linear-gradient\([^;]*var\(--lcars-signal-stops\)[^;]*;/g,
        ),
      ].map((match) => match[0]);

      expect(consumers.length).toBeGreaterThan(1);
      for (const consumer of consumers) {
        expect(consumer).toMatch(
          /linear-gradient\(\s*to (right|bottom|left|top)/,
        );
      }
    });
  });

  describe('square panels', () => {
    it('lets no Card or Paper override the theme\u2019s square default', () => {
      // `theme.ts` defaults Card and Paper to `radius: 0` - the curve on an
      // LCARS screen belongs to the elbow. A call site passing `radius="md"`
      // silently opts back out, which is how six panels kept rounded corners
      // inside the square frame after #1827 (#1836).
      //
      // Scoped to Card/Paper openings on purpose: this guard is about
      // PANELS. Controls and tags are square through the theme's
      // `defaultRadius: 0`, but an app-wide scan for `radius=` would also
      // fail Verify on a legitimately round Avatar or Skeleton (Codex review
      // on #1842).
      const offenders: string[] = [];
      for (const file of componentFiles(APP_DIRECTORY)) {
        const contents = readFileSync(file, 'utf8');
        for (const opening of contents.matchAll(/<(Card|Paper)\b([^>]*)>/g)) {
          const radius = opening[2].match(/radius=\{?['"]?([\w.]+)/);
          if (radius && radius[1] !== '0') {
            offenders.push(
              `${file.split('/app/')[1]}: <${opening[1]} radius=${radius[1]}>`,
            );
          }
        }
      }

      expect(offenders).toEqual([]);
    });
  });

  describe('one elbow per page', () => {
    it('draws the concentric elbow only in the page header', () => {
      // The elbow is the frame's device. `.lcars-panel::before` used to draw
      // a half-scale copy of it on every panel, so a route read as nested
      // chrome rather than one frame around a hierarchy of data (#1827).
      // Panels get a flat spine instead.
      const elbowRules = [...RULES.matchAll(/[^{}]*\{[^{}]*\}/g)]
        .map((match) => match[0])
        .filter((rule) => rule.includes('border-top-left-radius'));

      expect(elbowRules).not.toEqual([]);
      for (const rule of elbowRules) {
        // `.lcars-header::before` is the same elbow at the base breakpoint;
        // the tablet and mobile blocks replace it with the tapered build, and
        // the desktop frame draws it as the rail head turning into the arm.
        expect(rule).toMatch(
          /\.lcars-header::before|\.console-header\[data-current\]::before|> \.lcars-rail-head \{/,
        );
      }
    });

    it('draws every leading-edge accent bar as the one shared spine', () => {
      // Matched by SHAPE, not by colour: a route that adds its own bar in its
      // own hardcoded hue would otherwise not look like a spine to this test
      // at all. That is exactly how the work route arrived with a 4px
      // off-palette `cyan` bar beside Sessions' 4px teal one and the shared
      // 6px accent one (#1823).
      const bars = [...RULES.matchAll(/[^{}]*::before \{[^}]*\}/g)]
        .map((match) => match[0])
        .filter(
          (rule) =>
            /left:\s*0/.test(rule) &&
            /\bwidth:/.test(rule) &&
            // The elbow is built from borders, not a width; it is the one
            // accent shape that is deliberately not a spine.
            !rule.includes('border-top-left-radius'),
        );

      expect(bars).not.toEqual([]);
      for (const bar of bars) {
        expect(bar).toContain('var(--lcars-spine-width)');
        expect(bar).toContain('var(--lcars-accent)');
      }
    });
  });

  describe('rendered markdown', () => {
    it('renders untrusted Markdown through one component', () => {
      // Three call sites each constructed their own ReactMarkdown and each
      // restated the no-rehype-raw security decision in a comment. None gave
      // the output a class, so every link in a GitHub comment body fell
      // through to the browser's defaults (#1843).
      for (const view of [
        'render-card-markdown.tsx',
        'artifact-viewer.tsx',
        'sessions/[id]/transcript-timeline-view.tsx',
      ]) {
        expect(source(view)).toContain('<ConsoleMarkdown');
        expect(source(view)).not.toContain('<ReactMarkdown');
      }
      expect(source('action-item-card.tsx')).not.toContain('<ReactMarkdown');
    });

    it('colours markdown links, including :visited', () => {
      // Browsers do not inherit the unvisited colour into `:visited`, so
      // omitting it leaves the default #9E9EFF - which is how the only
      // dark-mode contrast failure in the console came about.
      expect(RULES).toMatch(/\.lcars-markdown a:visited/);
      expect(RULES).toMatch(
        /\.lcars-markdown a[^{]*\{[^}]*color: var\(--lcars-link\)/,
      );
    });
  });

  describe('palette discipline', () => {
    it('uses only color families the theme actually defines', () => {
      // theme.ts overrides Mantine's slots in place and defines no cyan or
      // indigo, so `var(--mantine-color-cyan-5)` silently resolved to stock
      // Mantine hues sitting outside the LCARS palette - which is how the
      // Sessions header ended up a different teal from the Sessions rail
      // pill (#1815).
      const defined = new Set([...Object.keys(theme.colors ?? {}), 'white']);
      const used = new Set(
        [...GLOBAL_CSS.matchAll(/--mantine-color-([a-z]+)-\d/g)].map(
          (match) => match[1],
        ),
      );

      expect([...used].filter((family) => !defined.has(family))).toEqual([]);
    });
  });

  describe('one frame', () => {
    it('puts every routed page in the one shared workspace', () => {
      // Shuttlebay and Work rendered straight onto the page ground with no
      // frame, no warning band and no toolbar while their neighbours had all
      // three (#1814, #1828). Later four routes wrapped the frame in their
      // own route-named copy; a page now names a variant instead.
      for (const view of [
        'page.tsx',
        'inbox/page.tsx',
        'runner-autoscaler-status.tsx',
        'work/page.tsx',
        'work/schedules/page.tsx',
        'work/issues/page.tsx',
        'work/jobs/jobs-panel.tsx',
        'sessions/page.tsx',
        'costs/page.tsx',
        'item/item-page.tsx',
        'sessions/[id]/page.tsx',
        'settings/page.tsx',
      ]) {
        expect(source(view)).toContain('<ConsoleWorkspace');
      }
    });

    it('keeps no route-named copy of the frame', () => {
      const offenders: string[] = [];
      for (const file of componentFiles(APP_DIRECTORY)) {
        const contents = readFileSync(file, 'utf8');
        const name = file.split('/app/')[1];
        // A wrapper component that only re-exports the frame under a
        // route's name is the copy this rule removed. (A page cannot name
        // its own frame class either: `ConsoleWorkspace` takes a variant,
        // not a className, so the type rejects it.)
        if (
          name !== 'console-workspace.tsx' &&
          name !== 'console-message.tsx' &&
          // TEMPORARY: the restored Agents page (as at 830c5a64^) keeps its
          // own workspace until it moves onto the shared frame.
          name !== 'agents/agents-workspace.tsx' &&
          /<ConsoleWorkspace\b/.test(contents) &&
          /export function \w+Workspace\(/.test(contents)
        ) {
          offenders.push(name);
        }
      }
      expect(offenders).toEqual([]);
    });

    it('styles every class a component names', () => {
      // A renamed rule whose element kept the old name renders unstyled and
      // no browser test notices: the one-scaffold rename left five such
      // orphans (Work's phone cards, Shuttlebay's columns, ...). Every
      // literal class a component writes must be defined in global.css or a
      // CSS module, or be a deliberate unstyled hook listed here.
      const defined = new Set(
        [
          RULES,
          ...cssModuleFiles(APP_DIRECTORY).map((file) =>
            readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
          ),
        ].flatMap((css) =>
          [...css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((match) => match[1]),
        ),
      );
      // Hooks that carry no rule of their own: tests or other selectors find
      // them, or they predate this guard. Adding one is a decision, not a
      // way to silence an orphan.
      const unstyled = new Set([
        'agent-run-meta',
        'agent-run-meta__actions',
        'blocked-work',
        'cli-session-title-link',
        'console-identity__login',
        'console-utility-trigger',
        'decision-kind-badge',
        'decision-list-controls',
        'decision-row__chevron',
        'decision-row__respond',
        'lcars-nav-label',
        'lcars-readout-strip__date',
        'lcars-tab-nav',
        'merge-blocked-reason-badge',
        // TEMPORARY: the restored Bridge Decision inbox (as at 830c5a64^)
        // until it draws `DecisionRow`.
        'ops-inbox__text',
        'ops-run-group',
        'remainder-disclosure',
        'session-ref-line',
        'waiting-on-deploy',
      ]);
      // Mantine's own classes, and the frame's per-variant modifier (the
      // `message` variant has no rule of its own).
      const unstyledPrefixes = [
        'mantine-',
        'lcars-rail-block--',
        'console-workspace--',
      ];
      const offenders: string[] = [];
      for (const file of componentFiles(APP_DIRECTORY)) {
        const name = file.split('/app/')[1];
        for (const token of classTokens(readFileSync(file, 'utf8'))) {
          if (
            defined.has(token) ||
            unstyled.has(token) ||
            unstyledPrefixes.some((prefix) => token.startsWith(prefix))
          ) {
            continue;
          }
          offenders.push(`${name}: ${token}`);
        }
      }
      expect([...new Set(offenders)]).toEqual([]);
    });

    it('names primitives and things in global.css, never a destination', () => {
      // `.sessions-table`, `.work-table` and `.costs-ledger-table` were one
      // table restated three times under three route names, and drifted.
      const classes = new Set(
        [...RULES.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((match) => match[1]),
      );
      // TEMPORARY: the restored Agents page's rules (as at 830c5a64^) until
      // it moves onto the shared frame and role-named classes.
      const restoredAgents = new Set([
        'agents-active',
        'agents-fleet-strip',
        'agents-workspace',
        'agents-workspace__operations',
        'agents-workspace__primary',
        'agents-workspace__secondary',
      ]);
      const routeNamed = [...classes].filter(
        (name) =>
          !restoredAgents.has(name) &&
          (/^(bridge|deck|inbox|queue|shuttlebay|work|sessions|costs|settings|jobs|schedules|task|agents|detail)[-_]/.test(
            name,
          ) ||
            (/-workspace(__|--|$)/.test(name) && !name.startsWith('console-'))),
      );
      expect(routeNamed).toEqual([]);
    });

    it('puts the message states in the frame too', () => {
      // Not found and the error boundary rendered bare text on the page
      // ground under an otherwise complete LCARS header (#1833). They are
      // not workspaces, but they obey the same rule: content lives inside
      // the frame.
      for (const view of ['not-found.tsx', 'error.tsx']) {
        expect(source(view)).toContain('<ConsoleMessage');
      }
      expect(source('console-message.tsx')).toContain('<ConsoleWorkspace');
    });

    it('leaves no route rendering its content outside a frame', () => {
      // Every routed page either composes a workspace itself
      // or delegates to one. `/work/schedules` was the last that did neither.
      for (const view of ['work/page.tsx', 'work/schedules/page.tsx']) {
        expect(source(view)).toContain('<ConsoleWorkspace');
      }
      // Shuttlebay's polling island owns the frame so refreshed warnings
      // reach the same warning band as its initial server snapshot.
      expect(source('shuttlebay/page.tsx')).toContain(
        '<RunnerAutoscalerStatus',
      );
      expect(source('runner-autoscaler-status.tsx')).toContain(
        '<ConsoleWorkspace',
      );
    });

    it('owns the warning and toolbar bands in one place', () => {
      expect(RULES).toContain('.console-workspace__warnings {');
      expect(RULES).toContain('.console-workspace__toolbar {');
      // Route-specific copies are what drifted; the shared class carries the
      // appearance and a route class may only arrange what is inside it.
      for (const band of ['warnings', 'toolbar']) {
        const routeCopies = [
          ...RULES.matchAll(
            new RegExp(`\\.([\\w-]+)-workspace__${band} \\{([^}]*)\\}`, 'g'),
          ),
        ].filter(
          (match) => match[1] !== 'console' && /background/.test(match[2]),
        );

        expect(routeCopies.map((match) => match[1])).toEqual([]);
      }
    });

    it('drops leading-column readout dividers on wrapped rows without shifting cell padding', () => {
      // Removing border-left and padding-left only on :first-child left every
      // subsequent wrapped row (e.g. row 2 col 1 on phones) with a stray outer
      // hairline, a 12px right indent relative to row 1, and a narrower
      // content box that shrank its 15cqi value font relative to cell 1.
      expect(RULES).toMatch(
        /\.lcars-readouts \{[^}]*container:\s*lcars-readouts \/ inline-size;/,
      );
      expect(RULES).toContain(
        '@container lcars-readouts (inline-size >= 19rem) and (inline-size < 28.5rem)',
      );
      expect(RULES).toContain('.lcars-readout:nth-child(2n + 1)');
      const firstChildRule = RULES.match(
        /\.lcars-readout:first-child \{([^}]*)\}/,
      );
      expect(firstChildRule).not.toBeNull();
      expect(firstChildRule?.[1]).not.toMatch(/padding-left:/);
    });

    it('holds a steady pending highlight on linked readout headings instead of flashing them', () => {
      // Linked readout labels are plain eyebrow headings, not filled rail
      // blocks. Sharing the rail pill's infinite stepped flash animation made
      // tapping a Bridge summary strobe its heading colours back and forth.
      const pendingAnimationRule = RULES.match(
        /([^{}]+)\{[^}]*animation:\s*lcars-nav-pending\b[^}]*\}/,
      );
      expect(pendingAnimationRule).not.toBeNull();
      expect(pendingAnimationRule?.[1]).not.toContain('lcars-readout__label');

      const readoutPendingRule = RULES.match(
        /a\.lcars-readout:has\(>\s*\.lcars-nav-pending\)\s*>\s*\.lcars-readout__label\s*\{([^}]*)\}/,
      );
      expect(readoutPendingRule).not.toBeNull();
      expect(readoutPendingRule?.[1]).toContain(
        'color: var(--lcars-ink-on-accent)',
      );
      expect(readoutPendingRule?.[1]).toContain(
        'background: var(--lcars-accent)',
      );
      expect(readoutPendingRule?.[1]).not.toContain('animation:');
    });
  });

  describe('one table, one panel, one status mark', () => {
    // docs/console-information-architecture.md "Rows, tables, panels and
    // status marks". Two table treatments, two panel builds and two status
    // marks drifted apart in colour, padding and head rules (`.ops-table` vs
    // `.data-table`, `Card.lcars-panel` vs `OpsPanel`, `.outcome-mark` vs
    // `StateMark`); each primitive now has one owner.
    const offendersOf = (
      owner: string,
      offends: (contents: string) => boolean,
    ): string[] =>
      componentFiles(APP_DIRECTORY)
        .map((file) => [file.split('/app/')[1], readFileSync(file, 'utf8')])
        .filter(([name, contents]) => name !== owner && offends(contents))
        .map(([name]) => name);

    it('draws every table through DataTable', () => {
      expect(
        offendersOf('data-table.tsx', (contents) =>
          /<(?:table|Table|TableScrollContainer)[\s>]|<Table\.ScrollContainer\b/.test(
            contents,
          ),
        ),
      ).toEqual([]);
      expect(RULES).not.toMatch(/\.ops-table\b|\.ops-num\b/);
    });

    it('builds every panel with OpsPanel', () => {
      // The Inbox's decision list is the recorded exception
      // (docs/console-information-architecture.md): its head borrows the
      // panel head's title, count and meta type, and nothing else.
      const borrowed: Record<string, readonly string[]> = {
        'queue-workspace.tsx': [
          'ops-panel__title',
          'ops-panel__count',
          'ops-panel__meta',
        ],
      };
      const offenders = componentFiles(APP_DIRECTORY).flatMap((file) => {
        const name = file.split('/app/')[1];
        if (name === 'ops-primitives.tsx') return [];
        return classTokens(readFileSync(file, 'utf8'))
          .filter((token) =>
            /^(?:lcars-panel|ops-panel(?:__\w+)?)$/.test(token),
          )
          .filter((token) => !borrowed[name]?.includes(token))
          .map((token) => `${name}: ${token}`);
      });
      expect(offenders).toEqual([]);
      expect(RULES).not.toMatch(/\.lcars-panel(?:[\s.:,{]|__)/);
    });

    it('draws every state with StateMark', () => {
      expect(
        offendersOf('ops-primitives.tsx', (contents) =>
          classTokens(contents).some((token) =>
            /^(?:ops-state|outcome-mark)$/.test(token),
          ),
        ),
      ).toEqual([]);
      expect(RULES).not.toMatch(/\.outcome-mark\b/);
      // A state drawn as a Badge took a Mantine colour from a state map
      // (`LIVENESS_COLORS`, `STATUS_COLORS`) or a ternary, with tones of its
      // own. A Badge's colour is a literal or one of these identity maps.
      const identityColours =
        /^(?:isClawPipeline\(pipeline\) \? 'orange' : )?(?:PIPELINE_COLORS\[pipeline\]|AGENT_COLORS\[agent\]|SOURCE_COLORS\[source\]|queueReason\.color|actionTypeMeta\(type\)\.color)$/;
      const badgeStates = componentFiles(APP_DIRECTORY).flatMap((file) =>
        jsxOpenings(readFileSync(file, 'utf8'), 'Badge')
          .map((opening) => attributeExpression(opening, 'color'))
          .filter(
            (colour): colour is string =>
              colour !== undefined &&
              !/^(?:'[^']*'|"[^"]*")$/.test(colour) &&
              !identityColours.test(colour),
          )
          .map((colour) => `${file.split('/app/')[1]}: ${colour}`),
      );
      expect(badgeStates).toEqual([]);
    });

    it('gives each state one tone, declared beside StateMark', () => {
      // A second map from states to tones, or to Mantine status colours, is
      // a second answer to "what colour is this state". Identity maps
      // (pipeline, agent, source) colour a name, not a state.
      const identityMaps = new Set([
        'PIPELINE_COLORS',
        'AGENT_COLORS',
        'SOURCE_COLORS',
      ]);
      const toneWord = /^'(?:ok|fail|warn|busy|idle|neutral)'$/;
      const statusColour =
        /^'(?:red|green|yellow|blue|gray|orange|teal|grape|violet|cyan|dark)'$/;
      const offenders = appSourceFiles(APP_DIRECTORY)
        .filter((file) => !file.endsWith('/ops-primitives.tsx'))
        .flatMap((file) => {
          const contents = readFileSync(file, 'utf8');
          return objectLiterals(contents)
            .filter(({ name, body }) => {
              const values = topLevelValues(body);
              const toneProperties =
                body.match(/\btone:\s*'(?:ok|fail|warn|busy|idle|neutral)'/g) ??
                [];
              return (
                toneProperties.length >= 2 ||
                (values.length >= 2 &&
                  (values.every((value) => toneWord.test(value)) ||
                    (!identityMaps.has(name) &&
                      values.every((value) => statusColour.test(value)))))
              );
            })
            .map(({ name }) => `${file.split('/app/')[1]}: ${name}`);
        });
      expect(offenders).toEqual([]);
    });
  });

  describe('one row component per thing', () => {
    // docs/console-information-architecture.md "Rows, tables, panels and
    // status marks". Each thing's rows were drawn by two to five components
    // or inline rows (a live run's `DispatchRow` and `LiveRunRow`, a
    // session's `SessionCard`, `CliSessionRow` and `SessionsList`, a work
    // item's `WorkCard`, `CompactItemRow`, stopped-work and Bridge wait
    // rows, a decision's `QueueItemRow` and `NativeDecisionRow`, a
    // schedule's `ScheduleCard`, the ledgers' compact lists) whose fields
    // drifted. Each row's test ids and classes now appear only in its one
    // component (`marker`), and that component draws each form and view's
    // row once: `roots` matches every row's root test id or class, so a
    // second drawing in the owner file changes its count.
    const ROWS = [
      {
        thing: 'live run',
        owner: 'run-rows.tsx',
        component: 'DispatchRow',
        marker: /\bcurrent-run-row\b/,
        roots: [/data-testid="current-run-row"/g, 2],
      },
      {
        thing: 'finished run',
        owner: 'run-rows.tsx',
        component: 'FinishedRunRow',
        marker: /\bfinished-run-row\b/,
        roots: [/data-testid="finished-run-row"/g, 2],
      },
      {
        thing: 'session',
        owner: 'session-row.tsx',
        component: 'SessionRow',
        marker:
          /\b(?:session-row-|session-card(?!s)|cli-session-(?:\$\{|link\b|liveness\b|live-view\b)|item-session-)/,
        roots: [
          /data-testid=\{`(?:session-row|session-card|cli-session|item-session)-\$\{/g,
          5,
        ],
      },
      {
        thing: 'work item',
        owner: 'item-row.tsx',
        component: 'ItemRow',
        marker:
          /\b(?:work-row-|work-card-|compact-item-|(?:parked-work-row|deploy-wait-item|blocked-item|item-priority|claimed-idle-(?:active-run|reason|session-link))\b)/,
        roots: [
          /data-testid=\{`(?:work-row|work-card|compact-item|\$\{WAIT_ROW_TEST_ID\[wait\]\})-|className="parked-work-row"/g,
          5,
        ],
      },
      {
        thing: 'decision',
        owner: 'decision-row.tsx',
        component: 'DecisionRow',
        marker: /\b(?:queue-row-|decision-row(?:__|--|-signal))/,
        roots: [/data-testid=\{`queue-row-/g, 2],
      },
      {
        thing: 'item run',
        owner: 'task/runs-section.tsx',
        component: 'RunRow',
        marker: /\bitem-run-row-|\brun-(?:state|result)\b|\brun-events-/,
        roots: [/data-testid=\{`(?:item-run-row-|\$\{anchorPrefix\}-)/g, 2],
      },
      {
        thing: 'schedule',
        owner: 'work/schedules/schedule-list.tsx',
        component: 'ScheduleRow',
        marker: /\bschedule-(?:card(?!s)|row-)/,
        roots: [/data-testid=\{`schedule-(?:row|card)-/g, 2],
      },
      {
        thing: 'spend',
        owner: 'costs/ledger-tables.tsx',
        component: 'LedgerRow',
        marker:
          /\b(?:ledger-card(?!s)|ledger-(?:issue|week)-row|spend-breakdown-(?:row|card)-|repo-spend-|spend-by-repo__(?:card|bar|meter))/,
        roots: [
          /data-testid=\{(?:testId\}|`\$\{testId\}-compact`|`(?:spend-breakdown-row|spend-breakdown-card|repo-spend)-)|className="spend-by-repo__card"/g,
          6,
        ],
      },
      {
        thing: 'runner',
        owner: 'runner-rows.tsx',
        component: 'RunnerRow',
        marker: /(?<![\w-])runner-\$\{/,
        roots: [/data-testid=\{`runner-\$\{/g, 1],
      },
    ] as const;

    it.each(ROWS)(
      'draws a $thing row only in $component',
      ({ owner, component, marker }) => {
        const drawers = componentFiles(APP_DIRECTORY)
          .filter((file) => marker.test(readFileSync(file, 'utf8')))
          .map((file) => file.split('/app/')[1]);
        expect(drawers).toEqual([owner]);
        expect(source(owner)).toMatch(
          new RegExp(`export function ${component}\\(`),
        );
      },
    );

    it.each(ROWS)(
      'draws each $thing form and view once in $component',
      ({ owner, roots: [root, count] }) => {
        expect(source(owner).match(root) ?? []).toHaveLength(count);
      },
    );

    it('keeps none of the retired row components', () => {
      const retired =
        /\b(?:function|const|let)\s+(?:LiveRunRow|CliSessionRow|SessionCard|SessionsList|WorkCard|CompactItemRow|QueueItemRow|NativeDecisionRow|ScheduleCard|IssueLedgerTableCompact|WeekLedgerTableCompact)\b/;
      expect(
        componentFiles(APP_DIRECTORY)
          .filter((file) => retired.test(readFileSync(file, 'utf8')))
          .map((file) => file.split('/app/')[1]),
      ).toEqual([]);
    });
  });

  describe('focus and scale tokens', () => {
    it('keeps the focus ring amber in both schemes with >=3:1 contrast on light', () => {
      // orange-4 (#ff9f45) measures 1.86:1 on the light ground (#f4f4f6),
      // failing WCAG 3:1 non-text contrast. Dark uses --lcars-amber (9.88:1);
      // light steps down to orange-7 (#bc5b00, 4.12:1).
      const focusRule = RULES.match(/:focus-visible\s*\{([^}]*)\}/);
      expect(focusRule).not.toBeNull();
      expect(focusRule?.[1]).toContain('var(--lcars-focus)');

      const dark = RULES.match(
        /:root\[data-mantine-color-scheme='dark'\] \{([^}]*)\}/,
      );
      const light = RULES.match(
        /:root\[data-mantine-color-scheme='light'\] \{([^}]*)\}/,
      );
      expect(dark?.[1]).toContain('--lcars-focus: var(--lcars-amber)');
      expect(light?.[1]).toContain(
        '--lcars-focus: var(--mantine-color-orange-7)',
      );
      expect(RULES).not.toMatch(/outline:[^;]*var\(--lcars-amber\)/);
    });

    it('expresses the type scale in rem rather than px', () => {
      // Fixed px font tokens ignore the user’s browser default font size.
      expect(RULES).not.toMatch(/--lcars-text-[a-z0-9-]+:\s*\d+(?:\.\d+)?px/);
    });

    it('keeps Mantine table header borders on structural --lcars-hairline', () => {
      // Body rows use the quieter --lcars-hairline-subtle via
      // --table-border-color; keep thead matching .data-table th.
      expect(RULES).toMatch(
        /\.mantine-Table-thead\s+\.mantine-Table-tr\s*\{[^}]*--table-border-color:\s*var\(--lcars-hairline\)/,
      );
    });
  });
});
