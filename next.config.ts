import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";

// Common security headers applied to every response. HSTS only in prod — dev
// runs on plain localhost. X-Frame-Options: DENY and the dashboard CSP are
// applied dynamically in src/proxy.ts for non-trigger routes so custom runtime
// MANTIS_PUBLIC_PATH prefixes never inherit dashboard framing/CSP headers.
const BASE_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  ...(isProd
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=63072000; includeSubDomains",
        },
      ]
    : []),
];

const config: NextConfig = {
  output: "standalone",
  // Workspace package resolved from its built dist (see packages/core); Next
  // must transpile it into the server/client bundles rather than treating it
  // as a node_modules external.
  transpilePackages: ["@mantis/core"],
  // Pin the workspace root: in a git worktree (or any layout where a parent
  // directory also holds a lockfile) the root inference picks the parent
  // checkout, which nests the standalone output under the worktree's relative
  // path and breaks `node .next/standalone/server.js`.
  turbopack: { root: import.meta.dirname },
  // Don't advertise the framework/version on every response.
  poweredByHeader: false,
  serverExternalPackages: ["postgres"],
  // Next's built-in `/path/` → `/path` 308 runs before the proxy and would
  // answer `<trigger URL>/` with a redirect that curl, SDKs and other
  // non-browser clients don't follow — so the bait never fires. src/proxy.ts
  // takes over: trigger URLs are rewritten onto the handler, every other
  // trailing-slash path gets the same 308 as before.
  skipTrailingSlashRedirect: true,
  async headers() {
    return [{ source: "/:path*", headers: BASE_HEADERS }];
  },
};

export default config;
