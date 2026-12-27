/** Where this deployment serves the viewer (docs/artifacts.md §6.1, §6.5). */
export const OUTLINE_ORIGIN = 'https://outline.lan.jlapenna.net';
export const SHARE_ORIGIN = 'https://share.lan.jlapenna.net';

/**
 * The HTML sandbox, on a host that never holds the reader's cookies.
 * `sandbox/index.html` names the one origin it accepts a page from, and
 * `Caddyfile` allows this frame.
 */
export const SANDBOX_URL = `${SHARE_ORIGIN}/share-viewer-sandbox/`;
