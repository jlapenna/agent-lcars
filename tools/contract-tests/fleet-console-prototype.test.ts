import { readFileSync } from 'node:fs';

import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';

it('labels the stopped-work action Retry in the canonical Work prototype', () => {
  const html = readFileSync('design/fleet-console.html', 'utf8');
  const dom = new JSDOM(html, {
    url: 'https://example.invalid/#work/items',
    runScripts: 'dangerously',
    beforeParse(window) {
      // The prototype listens for viewport changes even outside the Jobs page.
      Object.defineProperty(window, 'matchMedia', {
        value: () => ({ matches: false, addEventListener: vi.fn() }),
      });
    },
  });
  try {
    const buttons = dom.window.document.querySelectorAll(
      '[data-od-id="panel-stopped-work"] button',
    );
    const labels = Array.from(buttons, (button) => button.textContent.trim());
    expect(labels).toContain('Retry');
    expect(labels).not.toContain('Redispatch');
  } finally {
    dom.window.close();
  }
});
