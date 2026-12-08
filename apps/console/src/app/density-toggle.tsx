'use client';

import { UnstyledButton } from '@mantine/core';
import { useEffect, useState } from 'react';

import { type ConsoleDensity, LCARS_DENSITY_COOKIE } from './console-density';

export function applyConsoleDensity(density: ConsoleDensity): void {
  if (density === 'compact') {
    document.documentElement.dataset.density = 'compact';
  } else {
    delete document.documentElement.dataset.density;
  }
}

function readDocumentDensity(): ConsoleDensity {
  return document.documentElement.dataset.density === 'compact'
    ? 'compact'
    : 'comfortable';
}

// A text control on the Settings page beside ThemeToggle.
export function DensityToggle() {
  const [density, setDensity] = useState<ConsoleDensity>('comfortable');

  useEffect(() => {
    setDensity(readDocumentDensity());
  }, []);

  const toggleDensity = () => {
    const next: ConsoleDensity =
      density === 'compact' ? 'comfortable' : 'compact';
    setDensity(next);
    applyConsoleDensity(next);
    document.cookie = `${LCARS_DENSITY_COOKIE}=${next}; path=/; max-age=31536000`;
  };

  return (
    <UnstyledButton
      onClick={toggleDensity}
      fz="sm"
      className="settings-control"
    >
      {density === 'compact'
        ? 'Switch to comfortable table density'
        : 'Switch to compact table density'}
    </UnstyledButton>
  );
}
