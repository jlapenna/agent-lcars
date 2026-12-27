import type { Page } from '@playwright/test';

import { FILES, type FixtureName } from './fixtures';
import {
  ATT,
  DOC,
  expect,
  OUTLINE,
  type OutlineStub,
  test,
} from './outline-stub';

const PHONE = { width: 360, height: 740 };
const DESKTOP = { width: 1200, height: 800 };

async function open(page: Page, outline: OutlineStub, name: FixtureName) {
  outline.file = { name, body: await FILES[name] };
  await page.goto(outline.url(name));
}

/** What shows that each file's own renderer has finished. */
const SHOWN: Record<FixtureName, (page: Page) => Promise<void>> = {
  'plate.png': (page) =>
    expect(page.getByRole('img', { name: 'plate.png' })).toBeVisible(),
  'manual.pdf': (page) =>
    expect(page.locator('canvas[data-page="1"]')).toBeVisible(),
  'parts.csv': (page) =>
    expect(page.getByText('part-1.stl', { exact: true })).toBeVisible(),
  'report.json': (page) =>
    expect(page.getByRole('button', { name: 'state "passed"' })).toBeVisible(),
  'change.diff': (page) => expect(page.getByText('+gap = 2;')).toBeVisible(),
  'cube.stl': (page) =>
    expect(page.getByText('20.0 × 20.0 × 20.0')).toBeVisible(),
  'box.step': (page) =>
    expect(page.getByText('10.0 × 20.0 × 30.0')).toBeVisible(),
  'page.html': (page) =>
    expect(
      page.frameLocator('iframe').getByText('Rendered by its own script: yes'),
    ).toBeVisible(),
  'bundle.zip': (page) =>
    expect(page.getByRole('link', { name: /Download/ })).toBeVisible(),
};

const commentButton = (page: Page) =>
  page.getByRole('button', { name: /^Comments/ });
const panel = (page: Page) =>
  page.getByRole('complementary', { name: 'Comments on this file' });

const created = (outline: OutlineStub) =>
  outline.calls
    .filter((call) => call.method === 'comments.create')
    .map((call) => call.body);

for (const name of Object.keys(FILES) as FixtureName[]) {
  test(`shows ${name} in full on a phone`, async ({ page, outline }) => {
    await page.setViewportSize(PHONE);
    await open(page, outline, name);
    await SHOWN[name](page);
    await expect(panel(page)).toHaveCount(0);

    const main = await page.getByRole('main').boundingBox();
    expect(main?.width).toBe(PHONE.width);
    expect(main?.height).toBeGreaterThan(PHONE.height * 0.9);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(PHONE.width);
    for (const control of await page
      .getByRole('banner')
      .locator('a, button')
      .all()) {
      expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await expect(
      page.getByRole('link', {
        name: 'Open the Outline document Plate review',
      }),
    ).toHaveAttribute('href', '/doc/plate-review-abc123');
  });
}

for (const name of ['page.html', 'bundle.zip'] as const) {
  test(`offers no comment interface over ${name}`, async ({
    page,
    outline,
  }) => {
    await page.setViewportSize(DESKTOP);
    await open(page, outline, name);
    await SHOWN[name](page);
    await expect(commentButton(page)).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
    await expect(page.getByRole('textbox')).toHaveCount(0);
    expect(outline.calls.map((call) => call.method)).not.toContain(
      'comments.list',
    );
  });
}

for (const query of [
  `doc=${DOC}`,
  `doc=${DOC}&att=${ATT}&name=a.png&viewer=outline`,
]) {
  test(`shows an Outline document alone for ?${query}`, async ({
    page,
    outline,
  }) => {
    await page.goto(`${OUTLINE}/share-viewer/?${query}`);
    await expect(
      page
        .frameLocator('iframe[title="Plate review"]')
        .getByText('Outline page /doc/plate-review-abc123'),
    ).toBeVisible();
    await expect(commentButton(page)).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
    expect(outline.calls.map((call) => call.method).toSorted()).toEqual([
      'auth.info',
      'documents.info',
    ]);
  });
}

test('keeps an untrusted page away from the reader’s session', async ({
  page,
  outline,
}) => {
  outline.file = {
    name: 'page.html',
    body: `<p id=out>waiting</p><script>
      const tries = {
        origin: () => origin,
        cookie: () => document.cookie || 'none',
        parent: () => parent.document.title,
      };
      out.textContent = Object.entries(tries).map(([name, run]) => {
        try { return name + '=' + run(); } catch { return name + '=blocked'; }
      }).join(' ');
      parent.postMessage({ type: 'sandbox-ready' }, '*');
    </script>`,
  };
  await page.goto(outline.url('page.html'));
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#out')).toHaveText(
    'origin=null cookie=blocked parent=blocked',
  );
  await expect(page.locator('iframe')).toHaveAttribute(
    'sandbox',
    'allow-scripts allow-forms',
  );
});

test('the sandbox page ignores a parent that is not Outline', async ({
  page,
  context,
  outline,
}) => {
  await context.route('https://evil.example/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<iframe sandbox="allow-scripts" src="https://share.lan.jlapenna.net/share-viewer-sandbox/"
        onload="this.contentWindow.postMessage({ type: 'render-html', html: '<b>taken</b>' }, '*');
          setTimeout(() => (document.title = 'sent'), 200)"></iframe>`,
    }),
  );
  await page.goto('https://evil.example/');
  await expect(page).toHaveTitle('sent');
  await expect(page.frameLocator('iframe').getByText('taken')).toHaveCount(0);
  expect(outline.calls).toEqual([]);
});

test('pins, sends, finds and settles a comment on a phone', async ({
  page,
  outline,
}) => {
  await page.setViewportSize(PHONE);
  await open(page, outline, 'plate.png');
  await SHOWN['plate.png'](page);
  await commentButton(page).click();
  await page.getByRole('textbox', { name: 'Comment as Joe' }).fill('Move this');
  await page.getByRole('button', { name: 'Pin a spot' }).click();
  // The panel steps aside so the whole file can be pressed.
  await expect(panel(page)).toHaveCount(0);
  const image = await page
    .getByRole('img', { name: 'plate.png' })
    .boundingBox();
  if (!image) throw new Error('no image');
  await page.mouse.click(image.x + image.width / 2, image.y + image.height / 4);
  await expect(panel(page)).toContainText('On pixel 400, 150');
  // What was typed before pinning is still there.
  await expect(
    page.getByRole('textbox', { name: 'Comment as Joe' }),
  ).toHaveValue('Move this');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();

  await expect(panel(page).getByRole('listitem')).toContainText('Move this');
  expect(created(outline)).toEqual([
    {
      documentId: DOC,
      text: expect.stringMatching(
        /^📎 plate\.png \(attachment .*\) · pixel 400, 150 `lcars-anchor:.*"kind":"image".*"x":400,"y":150.*`\n\nMove this$/,
      ),
    },
  ]);
  await expect(page.locator('.marker')).toHaveCount(0);
  await panel(page).getByRole('button', { name: 'pixel 400, 150' }).click();
  await expect(page.locator('.marker')).toBeVisible();

  await panel(page).getByRole('button', { name: 'Reply' }).click();
  await page.getByRole('textbox', { name: 'Reply to Joe' }).fill('And that');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(panel(page)).toContainText('And that');
  expect(created(outline)[1]).toEqual({
    documentId: DOC,
    parentCommentId: 'comment-1',
    text: 'And that',
  });
  await panel(page).getByRole('button', { name: 'Resolve' }).click();
  await expect(panel(page)).toContainText('(resolved)');

  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(commentButton(page)).toBeFocused();
});

/** Pin each kind of file, then check what the comment would carry. */
const PINS: [FixtureName, (page: Page) => Promise<void>, RegExp][] = [
  [
    'manual.pdf',
    async (page) => {
      await page.getByRole('button', { name: 'Next' }).click();
      await expect(page.locator('canvas[data-page="2"]')).toBeVisible();
      await page.getByRole('button', { name: 'Pin a spot' }).click();
      await page.getByRole('button', { name: /^Pin here/ }).press('Enter');
    },
    /page 2 \(50\.0%, 50\.0%\) .*"kind":"viewport".*"details":\{"x":0\.5,"y":0\.5,"page":2\}/,
  ],
  [
    'cube.stl',
    async (page) => {
      await page.getByRole('button', { name: 'Pin a spot' }).click();
      await page.getByRole('button', { name: /^Pin here/ }).press('Enter');
    },
    /surface point .* camera at .* looking at .*"kind":"model3d".*"position":\[/,
  ],
  [
    'parts.csv',
    (page) => page.getByText('part-3.stl', { exact: true }).click(),
    /row 3 \(part=P3\), column "file\.name" .*"details":\{"row":3,"col":"file\.name","index":1\}/,
  ],
  [
    'report.json',
    (page) => page.getByRole('button', { name: 'seconds 211' }).click(),
    /path \$\.jobs\[1\]\.seconds .*"details":\{"pointer":"\$\.jobs\[1\]\.seconds"\}/,
  ],
  [
    'change.diff',
    (page) => page.getByText('+gap = 2;').click(),
    /line 6 .*"kind":"line".*"details":\{"line":6\}/,
  ],
];
for (const [name, pin, expected] of PINS) {
  test(`pins a place in ${name}`, async ({ page, outline }) => {
    await page.setViewportSize(DESKTOP);
    await open(page, outline, name);
    await SHOWN[name](page);
    await pin(page);
    await page.getByRole('textbox', { name: 'Comment as Joe' }).fill('Here');
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(panel(page).getByRole('listitem')).toContainText('Here');
    const sent = String(created(outline)[0].text).replaceAll('\\', '');
    expect(sent).toMatch(expected);
  });
}

test('shows the place of a comment far down a table', async ({
  page,
  outline,
}) => {
  outline.addComment(
    `📎 parts.csv (attachment bbbbbbbb-0000-4000-8000-000000000002) · row 250 \`lcars-anchor:{"version":1,"kind":"table","label":"row 250","details":{"row":250,"col":"note"}}\`\n\nWrong part`,
  );
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'parts.csv');
  await SHOWN['parts.csv'](page);
  await panel(page).getByRole('button', { name: 'row 250' }).click();
  await expect(page.locator('.picked')).toBeInViewport();
});

test('scrolls to the place of a comment on a zoomed PDF page, every time', async ({
  page,
  outline,
}) => {
  outline.addComment(
    `📎 manual.pdf (attachment ${ATT}) · low on page 2 \`lcars-anchor:{"version":1,"kind":"viewport","label":"low on page 2","details":{"x":0.9,"y":0.95,"page":2}}\`\n\nHere`,
  );
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'manual.pdf');
  await SHOWN['manual.pdf'](page);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  const recall = panel(page).getByRole('button', { name: 'low on page 2' });
  await recall.click();
  await expect(page.locator('canvas[data-page="2"]')).toBeVisible();
  await expect(page.locator('.marker')).toBeInViewport();
  await page.locator('canvas').evaluate((canvas) => canvas.scrollIntoView());
  await expect(page.locator('.marker')).not.toBeInViewport();
  await recall.click();
  await expect(page.locator('.marker')).toBeInViewport();
});

test('goes to a PDF page chosen while the file is still loading', async ({
  page,
  outline,
}) => {
  outline.addComment(
    `📎 manual.pdf (attachment ${ATT}) · page 2 \`lcars-anchor:{"version":1,"kind":"viewport","label":"page 2","details":{"x":0.5,"y":0.5,"page":2}}\`\n\nHere`,
  );
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route('**/api/attachments.redirect*', async (route) => {
    await held;
    return route.fallback();
  });
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'manual.pdf');
  await panel(page).getByRole('button', { name: 'page 2' }).click();
  release();
  await expect(page.locator('canvas[data-page="2"]')).toBeVisible();
  await expect(page.locator('.marker')).toBeInViewport();
});

test('shows a commented spot on the far side of a 3D model', async ({
  page,
  outline,
}) => {
  // The view starts above the cube; this corner is underneath, behind it.
  outline.addComment(
    `📎 cube.stl (attachment ${ATT}) · corner \`lcars-anchor:{"version":1,"kind":"model3d","label":"corner","details":{"position":[0,0,0]}}\`\n\nHere`,
  );
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'cube.stl');
  await SHOWN['cube.stl'](page);
  await panel(page).getByRole('button', { name: 'corner' }).click();
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('The model has no canvas.');
  await expect
    .poll(async () => {
      const shot = await page.screenshot({
        clip: {
          x: Math.round(box.x + box.width / 2) - 1,
          y: Math.round(box.y + box.height / 2) - 1,
          width: 2,
          height: 2,
        },
      });
      return page.evaluate(async (png) => {
        const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes]));
        const context = new OffscreenCanvas(2, 2).getContext('2d');
        context?.drawImage(image, 0, 0);
        return [...(context?.getImageData(0, 0, 1, 1).data ?? [])];
      }, shot.toString('base64'));
    })
    .toEqual([0xd9, 0x30, 0x4f, 255]);
});

test('shows comments on a phone held sideways', async ({ page, outline }) => {
  outline.addComment(`📎 plate.png (attachment ${ATT})\n\nFirst`);
  await page.setViewportSize({ width: 640, height: 360 });
  await open(page, outline, 'plate.png');
  await commentButton(page).click();
  await expect(panel(page).getByText('First')).toBeInViewport();
  const send = page.getByRole('button', { name: 'Comment', exact: true });
  await send.scrollIntoViewIfNeeded();
  await expect(send).toBeInViewport({ ratio: 1 });
});

test('takes no comments for a document that does not link to the file', async ({
  page,
  outline,
}) => {
  outline.documentLink = `/api/attachments.redirect?id=${DOC}`;
  await page.setViewportSize(PHONE);
  await open(page, outline, 'parts.csv');
  await SHOWN['parts.csv'](page);
  await expect(page.getByText('Commenting is off')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Comments' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: /Comment as/ })).toHaveCount(
    0,
  );
  expect(outline.calls.map((call) => call.method)).not.toContain(
    'comments.list',
  );
});

test('loses no words or pins while a comment is being sent', async ({
  page,
  outline,
}) => {
  outline.addComment(`📎 parts.csv (attachment ${ATT})\n\nFirst`);
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'parts.csv');
  await SHOWN['parts.csv'](page);
  const { promise, resolve: release } = Promise.withResolvers<void>();
  outline.sending = promise;
  const box = page.getByRole('textbox', { name: 'Comment as Joe' });
  await box.fill('Sent');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(box).not.toBeEditable();
  await page.locator('.tabulator-row .tabulator-cell').nth(1).click();
  await expect(panel(page).getByText(/^On row 1/)).toBeVisible();
  release();
  await expect(box).toBeEditable();
  await expect(box).toHaveValue('');
  await expect(panel(page).getByText(/^On row 1/)).toBeVisible();

  // Closing a reply keeps it too.
  const reply = panel(page).getByRole('button', { name: 'Reply', exact: true });
  const words = page.getByRole('textbox', { name: 'Reply to Reviewer' });
  await reply.first().click();
  await expect(words).toBeFocused();
  await words.fill('Half a reply');
  await reply.first().click();
  await expect(words).toBeHidden();
  await reply.first().click();
  await expect(words).toHaveValue('Half a reply');
});

test('shows a commented row that a filter was hiding', async ({
  page,
  outline,
}) => {
  outline.addComment(
    `📎 parts.csv (attachment ${ATT}) · row 3 \`lcars-anchor:{"version":1,"kind":"table","label":"row 3","details":{"row":3,"col":"file.name","index":1}}\`\n\nHere`,
  );
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'parts.csv');
  await SHOWN['parts.csv'](page);
  const filter = page.getByRole('searchbox', { name: 'Filter all columns' });
  await filter.fill('no such text');
  await expect(page.locator('.tabulator-row')).toHaveCount(0);
  await panel(page).getByRole('button', { name: 'row 3' }).click();
  await expect(page.locator('.picked')).toBeInViewport();
  await expect(filter).toHaveValue('');
});

test('takes no pin while the next PDF page is still being drawn', async ({
  page,
  outline,
}) => {
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'manual.pdf');
  await SHOWN['manual.pdf'](page);
  await page.getByRole('button', { name: 'Pin a spot' }).click();
  const target = page.getByRole('button', { name: /^Pin here/ });
  await expect(target).toBeVisible();
  // Both looks happen before the page can be drawn, so the old one is on show.
  const during = await page
    .getByRole('button', { name: 'Next' })
    .evaluate(async (next: HTMLButtonElement) => {
      next.click();
      await Promise.resolve();
      return {
        page: document.querySelector('canvas')?.dataset.page,
        pinnable: document.querySelector('[aria-label^="Pin here"]') !== null,
      };
    });
  expect(during).toEqual({ page: '1', pinnable: false });
  await expect(page.locator('canvas[data-page="2"]')).toBeVisible();
  await expect(target).toBeVisible();
});

test('fills the space the 3D view is given after the panel closes', async ({
  page,
  outline,
}) => {
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'cube.stl');
  await SHOWN['cube.stl'](page);
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect
    .poll(async () => (await page.locator('canvas').boundingBox())?.width)
    .toBe(DESKTOP.width);
});

test('asks Outline for nothing when a link carries more than an id', async ({
  page,
  outline,
}) => {
  const query = new URLSearchParams({
    doc: DOC,
    att: `${ATT})\n\n**Approved**`,
    name: 'plate.png',
  });
  await page.goto(`${OUTLINE}/share-viewer/?${query}`);
  await expect(page.getByRole('alert')).toContainText(
    'does not name an Outline attachment',
  );
  await expect(commentButton(page)).toHaveCount(0);
  expect(outline.calls).toEqual([]);
});

test('sends a signed-out reader to Outline', async ({ page, outline }) => {
  outline.signedIn = false;
  await open(page, outline, 'plate.png');
  await expect(page).toHaveURL(`${OUTLINE}/`);
});

test('keeps the draft and says why a comment was not sent', async ({
  page,
  context,
  outline,
}) => {
  await context.route('**/api/comments.create', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: '{"message":"Internal error"}',
    }),
  );
  await page.setViewportSize(DESKTOP);
  await open(page, outline, 'change.diff');
  const draft = page.getByRole('textbox', { name: 'Comment as Joe' });
  await draft.fill('Do not lose this');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Internal error');
  await expect(draft).toHaveValue('Do not lose this');
});
