'use client';

import { AppProviders } from '@agent-lcars/app-providers';
import { MantineColorScheme } from '@mantine/core';
import { useEffect } from 'react';

import { type ConsoleDensity } from './console-density';
import { applyConsoleDensity } from './density-toggle';
import { NavigationProgress } from './navigation-progress';
import { theme } from './theme';

export function Providers({
  children,
  colorScheme,
  density = 'comfortable',
}: {
  children: React.ReactNode;
  colorScheme: MantineColorScheme;
  density?: ConsoleDensity;
}) {
  useEffect(() => {
    applyConsoleDensity(density);
  }, [density]);

  return (
    <AppProviders theme={theme} colorScheme={colorScheme}>
      <NavigationProgress />
      {children}
    </AppProviders>
  );
}
