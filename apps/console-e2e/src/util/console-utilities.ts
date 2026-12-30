import type { Page } from '@playwright/test';

/** The control that remains in the header and receives focus on dismissal. */
export function newWorkTrigger(page: Page) {
  return page.getByRole('button', {
    name:
      (page.viewportSize()?.width ?? 1280) < 768
        ? 'More console options'
        : 'New work',
    exact: true,
  });
}

export async function openNewWork(
  page: Page,
  { keyboard = false }: { keyboard?: boolean } = {},
) {
  const trigger = newWorkTrigger(page);
  const activate = async (control: typeof trigger) => {
    if (keyboard) {
      await control.focus();
      await control.press('Enter');
    } else {
      await control.click();
    }
  };
  await activate(trigger);
  if ((page.viewportSize()?.width ?? 1280) < 768) {
    await activate(
      page.getByRole('menuitem', { name: 'New work', exact: true }),
    );
  }
}
