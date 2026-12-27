/**
 * Where this deployment serves the HTML sandbox (docs/artifacts.md §6.5): a
 * host that never holds the reader's cookies. `sandbox/index.html` names the
 * one origin it accepts a page from, and `Caddyfile` allows this frame.
 */
export const SANDBOX_URL =
  'https://share.lan.jlapenna.net/share-viewer-sandbox/';
