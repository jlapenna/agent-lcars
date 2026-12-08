import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LCARS_DENSITY_COOKIE } from './console-density';
import { DensityToggle } from './density-toggle';

describe('DensityToggle', () => {
  beforeEach(() => {
    delete document.documentElement.dataset.density;
    document.cookie = `${LCARS_DENSITY_COOKIE}=; path=/; max-age=0`;
  });

  afterEach(() => {
    delete document.documentElement.dataset.density;
  });

  it('defaults to comfortable and switches to compact with cookie and attribute', () => {
    render(
      <MantineProvider>
        <DensityToggle />
      </MantineProvider>,
    );

    const button = screen.getByRole('button', {
      name: 'Switch to compact table density',
    });
    fireEvent.click(button);

    expect(document.documentElement.dataset.density).toBe('compact');
    expect(document.cookie).toContain(`${LCARS_DENSITY_COOKIE}=compact`);
    expect(
      screen.getByRole('button', {
        name: 'Switch to comfortable table density',
      }),
    ).toBeTruthy();
  });

  it('reads existing compact density and switches back to comfortable', () => {
    document.documentElement.dataset.density = 'compact';
    render(
      <MantineProvider>
        <DensityToggle />
      </MantineProvider>,
    );

    const button = screen.getByRole('button', {
      name: 'Switch to comfortable table density',
    });
    fireEvent.click(button);

    expect(document.documentElement.dataset.density).toBeUndefined();
    expect(document.cookie).toContain(`${LCARS_DENSITY_COOKIE}=comfortable`);
  });
});
