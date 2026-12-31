import { readFileSync } from 'node:fs';

import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';

function renderPrototype(route: string) {
  const html = readFileSync('design/fleet-console.html', 'utf8');
  return new JSDOM(html, {
    url: `https://example.invalid/#work/${route}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      // The prototype listens for viewport changes even outside the Jobs page.
      Object.defineProperty(window, 'matchMedia', {
        value: () => ({ matches: false, addEventListener: vi.fn() }),
      });
    },
  });
}

it('labels the stopped-work action Retry in the canonical Work prototype', () => {
  const dom = renderPrototype('items');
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

it('names the measured cost, review and intervention scopes in Performance', () => {
  const dom = renderPrototype('performance');
  try {
    const headers = dom.window.document.querySelectorAll(
      'table[aria-label="Factory outcomes"] th[scope="row"]',
    );
    expect(Array.from(headers, (header) => header.textContent.trim())).toEqual(
      expect.arrayContaining([
        'Cost per priced verified PR',
        'First-review verified deliveries',
        'Formal human change requests per delivery',
      ]),
    );
  } finally {
    dom.window.close();
  }
});
