import localFont from 'next/font/local';

// These are vendored copies of the Latin subsets previously fetched by
// next/font/google. Keeping them in-repo makes production builds independent
// of fonts.gstatic.com without changing the rendered faces.

// Condensed geometric display face for headings/eyebrows only — the
// LCARS-panel-lettering register. Never used for body copy.
export const displayFont = localFont({
  src: '../../public/fonts/Antonio-500-700.woff2',
  weight: '500 700',
  style: 'normal',
  variable: '--font-display',
  // Not preloaded, to keep cold-route bandwidth for body text and action
  // hydration. A face that is not preloaded is not ready at first paint, so
  // `swap` lays every heading, nav pill and rail label out in the fallback
  // metrics first and then re-measures the whole command row when this file
  // arrives (measured: every `a.lcars-nav-pill` changing width at 267-319ms,
  // the largest layout-shift source on every route). `optional` renders the
  // fallback and only uses this face when it is already cached, so the row
  // never re-measures.
  preload: false,
  display: 'optional',
});

// Body/UI face. IBM Plex Sans reads as "engineered instrument" rather than
// generic SaaS sans, and shares a designed-together mono sibling below.
export const bodyFont = localFont({
  src: '../../public/fonts/IBMPlexSans-400-600.woff2',
  weight: '400 600',
  style: 'normal',
  variable: '--font-body',
  display: 'swap',
});

// Data face: session/run IDs, takeover commands, transcript dumps, error
// digests — unifies three previously-divergent monospace mechanisms.
export const monoFont = localFont({
  src: [
    {
      path: '../../public/fonts/IBMPlexMono-400.woff2',
      weight: '400',
      style: 'normal',
    },
    {
      path: '../../public/fonts/IBMPlexMono-500.woff2',
      weight: '500',
      style: 'normal',
    },
  ],
  variable: '--font-mono',
  // Request each data weight when used rather than preloading both on every
  // route - and, for the same reason as the display face above, do not swap a
  // late face into text that has already been measured: the rail readouts and
  // the header's sync line are monospace, and a swap re-measured them at the
  // same moment as the nav row.
  preload: false,
  display: 'optional',
});
