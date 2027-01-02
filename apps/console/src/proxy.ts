import { createAuthProxy } from './lib/auth-proxy';

export const config = {
  matcher: [
    /*
     * Match all request paths EXCEPT:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - static assets (.svg, .png, .jpg, etc) and the web app manifest,
     *   which browsers fetch without credentials when installing the app
     * - /api/auth (Auth.js endpoints — must be accessible unauthenticated)
     * - the exact Outline webhook path (the handler owns maintenance and
     *   HMAC checks, and needs the original body beyond the proxy clone cap)
     * - the exact hook source path /api/hooks/<name> (#3849): the proxy
     *   would buffer up to its clone cap before the handler's 4 KiB bound
     *   and read deadline apply, so the handler owns maintenance and HMAC
     */
    '/((?!_next/static|_next/image|api/auth|api/control-plane/outline/webhook/?$|api/hooks/[a-z][a-z0-9-]{0,31}/?$|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|webmanifest)$).*)',
  ],
};

// These control-plane routes do not use browser sessions: the webhook routes
// verify raw-body HMACs.
// Exported (rather than kept inline in the createAuthProxy call below) so
// proxy.test.ts can iterate the real list instead of maintaining its own
// copy that can silently drift out of coverage as routes are added (#863).
// A missing entry here is exactly what left /api/control-plane/
// recovery-observation rejecting 100% of its callers since it shipped,
// until #885 fixed it - a hand-copied test list can't catch an entry that
// was never added to either list. (recovery-observation and
// reconciliation's predecessor was retired in #1015 Wave 4 along with the legacy
// broker machinery they backed.)
// proxy.test.ts derives the required entries from the route files on disk,
// which also retires stale webhook/probe entries (#885).
export const publicRoutes = [
  '/login',
  '/api/logs/error',
  '/api/control-plane/webhook',
  '/api/control-plane/slack/webhook',
  '/api/control-plane/slack/process',
  '/api/control-plane/linear/webhook',
  '/api/control-plane/outline/webhook',
  '/api/control-plane/linear/process',
  '/api/control-plane/transcript-index',
  '/api/control-plane/webhook/process',
  '/api/control-plane/webhook/events',
];

// Exported for the same reason publicRoutes is: proxy.test.ts iterates the
// real list and derives what must appear in it from the route files on disk.
export const publicPrefixes = [
  // Both routes are guarded by isE2eTesting() themselves (403 outside e2e);
  // they must be reachable without a session because the Playwright test
  // process calls them directly via fetch(), not through the browser page
  // that carries the X-e2e-auth-user header.
  '/api/e2e/',
  '/api/quick-task-evidence/v1/',
  // Bearer-authenticated work API. Its 401 is the router-level `operator`
  // middleware in work-router.ts, not this cookie check: a service account
  // presenting a Google-signed ID token carries no session cookie, so
  // leaving it behind the gate would reject every machine caller with a
  // bare {"error":"Unauthorized"} before oRPC ever routed the request. The
  // route still reads an Auth.js session when no bearer is present, so a
  // console operator is authenticated exactly as before.
  //
  // The trailing slash is load-bearing. Matching here is a plain
  // `startsWith`, so a slashless '/api/work/v1' would also open a future
  // sibling segment like '/api/work/v1beta/...' -- silently, and without
  // that route ever being considered. (oRPC's own prefix matcher is
  // segment-aware, so the handler was never at risk; this list is the
  // permissive one.) Every neighbouring entry ends in '/' for the same
  // reason.
  '/api/work/v1/',
];

export default createAuthProxy({
  publicRoutes,
  publicPrefixes,
});
