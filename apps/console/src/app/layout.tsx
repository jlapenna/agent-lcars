import './mantine-styles';
import '@mantine/notifications/styles.css';
import './global.css';

import { BrowserErrorReporter } from '@agent-lcars/app-providers';
import {
  ColorSchemeScript,
  MantineColorScheme,
  mantineHtmlProps,
} from '@mantine/core';
import type { Metadata, Viewport } from 'next';
import { cookies, headers } from 'next/headers';
import { Suspense } from 'react';

import { auth } from '../auth';
import { APP_GROUND } from '../lib/app-ground';
import { consoleDescription } from '../lib/deployment';
import { loadShellIdentity } from '../lib/shell-readouts';
import { type ConsoleDensity, LCARS_DENSITY_COOKIE } from './console-density';
import { ConsoleNavigationProvider } from './console-navigation-context';
import { ShellIdentityProvider } from './console-shell-state';
import { bodyFont, displayFont, monoFont } from './fonts';
import { InboxNotificationsProvider } from './inbox-notifications';
import { Providers } from './providers';

export const viewport: Viewport = {
  // Without this, mobile browsers that don't detect our Mantine-driven dark
  // mode support (it's applied via a CSS custom property, not a literal
  // `dark`/`light` value some browser heuristics look for) can apply their
  // own auto-darkening on top of our own colors, inverting some elements
  // against their non-inverted backgrounds (#2815).
  colorScheme: 'light dark',
  // The installed app's status bar and task switcher take the console ground.
  themeColor: APP_GROUND,
};

export const metadata: Metadata = {
  title: 'Agent LCARS',
  description: consoleDescription(),
  applicationName: 'Agent LCARS',
  appleWebApp: { capable: true, title: 'LCARS', statusBarStyle: 'black' },
  icons: { apple: '/apple-touch-icon.png' },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      {...mantineHtmlProps}
      className={`${displayFont.variable} ${bodyFont.variable} ${monoFont.variable}`}
    >
      <head>
        {/* Stays outside Suspense and takes the same 'dark' fallback the
            cookie read below defaults to: this script runs before paint, so
            deferring it is what would cause a flash. The cookie-derived
            value still reaches Providers, which is what SSR markup matches
            against. */}
        <ColorSchemeScript defaultColorScheme="dark" />
        {/* Same reasoning for density: the cookie is only readable inside
            the Suspense boundary, so a static pre-paint script applies it to
            <html> before first paint and compact tables never shift. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `document.cookie.split('; ').indexOf('${LCARS_DENSITY_COOKIE}=compact')>-1&&(document.documentElement.dataset.density='compact')`,
          }}
        />
      </head>
      <body>
        {/* `cacheComponents` requires the cookie/header reads to sit inside
            a boundary. They gate only the shell's own chrome, so this
            streams rather than blocking the document. */}
        <Suspense fallback={null}>
          <DynamicShell>{children}</DynamicShell>
        </Suspense>
      </body>
    </html>
  );
}

async function DynamicShell({ children }: { children: React.ReactNode }) {
  // Sanitize the trace id (strictly hex, 32 chars) to safely embed it client-side.
  const traceId = ((await headers()).get('x-cloud-trace-context') || '')
    .split('/')[0]
    .replace(/[^a-f0-9]/gi, '')
    .substring(0, 32);

  // Read the toggle's cookie so the SSR-rendered page already agrees with
  // the user's last choice instead of flashing the default on every reload.
  const cookieStore = await cookies();
  const cookieValue = cookieStore.get('mantine-color-scheme')?.value;
  const colorScheme: MantineColorScheme =
    cookieValue === 'light' || cookieValue === 'dark' || cookieValue === 'auto'
      ? cookieValue
      : 'dark';
  const density: ConsoleDensity =
    cookieStore.get(LCARS_DENSITY_COOKIE)?.value === 'compact'
      ? 'compact'
      : 'comfortable';

  // The identity rides the first paint so the header and rail head do not
  // shift when the frame's readouts arrive.
  const [session, identity] = await Promise.all([auth(), loadShellIdentity()]);

  return (
    <>
      <BrowserErrorReporter traceId={traceId} />
      <Providers colorScheme={colorScheme} density={density}>
        <ConsoleNavigationProvider
          navigationKeys={
            session?.user.isAdmin ? undefined : session ? ['work'] : []
          }
        >
          <ShellIdentityProvider identity={identity}>
            {session?.user.isAdmin && session.user.id ? (
              <InboxNotificationsProvider principalId={session.user.id}>
                {children}
              </InboxNotificationsProvider>
            ) : (
              children
            )}
          </ShellIdentityProvider>
        </ConsoleNavigationProvider>
      </Providers>
    </>
  );
}
