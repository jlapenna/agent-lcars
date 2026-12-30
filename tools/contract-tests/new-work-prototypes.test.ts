import { readFileSync } from 'node:fs';

import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';

it.each(
  [
    {
      prototype: 'fleet-console',
      dialog: '#brief',
      control: 'input[type=checkbox]',
      levels: 2,
    },
    {
      prototype: 'developer-work',
      dialog: '#modal',
      control: 'input[name=startAt]',
      levels: 1,
    },
  ].flatMap((form) => [false, true].map((wide) => ({ ...form, wide }))),
)(
  'shows New work attachments and responsive options in $prototype (initial wide=$wide)',
  ({ prototype, dialog, control, levels, wide }) => {
    const viewport = Object.assign(new EventTarget(), { matches: wide });
    const dom = new JSDOM(readFileSync(`design/${prototype}.html`, 'utf8'), {
      url: 'https://example.invalid/',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, {
          structuredClone,
          scrollTo: vi.fn(),
          ResizeObserver: class {
            observe = vi.fn();
            disconnect = vi.fn();
          },
          matchMedia: (query: string) =>
            query === '(min-width: 48em)'
              ? viewport
              : { matches: false, addEventListener: vi.fn() },
        });
        window.HTMLDialogElement.prototype.showModal = function () {
          this.open = true;
        };
      },
    });
    try {
      const { document } = dom.window;
      // Work Home builds its form on demand. Fleet ships it in the page.
      if (prototype === 'developer-work') {
        document.querySelector<HTMLElement>('[data-od-id="new-work"]')!.click();
      }
      const form = document.querySelector(dialog)!;
      const picker = form.querySelector('input[type=file]');
      expect.soft(picker?.closest('details')).toBeNull();
      expect
        .soft(picker?.compareDocumentPosition(form.querySelector('textarea')!))
        .toBe(dom.window.Node.DOCUMENT_POSITION_PRECEDING);

      // Follow the actual control through every enclosing disclosure.
      const disclosures: HTMLDetailsElement[] = [];
      let details = form.querySelector(control)?.closest('details');
      while (details) {
        disclosures.push(details);
        details = details.parentElement?.closest('details');
      }
      expect.soft(disclosures).toHaveLength(levels);
      for (const disclosure of disclosures) {
        expect(disclosure.open).toBe(wide);
        expect(disclosure.querySelector('summary')?.hidden).toBe(wide);
      }
      if (wide) return;

      viewport.matches = true;
      viewport.dispatchEvent(new Event('change'));
      for (const details of disclosures) {
        expect(details.open).toBe(true);
        expect(details.querySelector('summary')?.hidden).toBe(true);
      }
    } finally {
      dom.window.close();
    }
  },
);
