/** @type {import('next').NextConfig} */
const backend = process.env.BACKEND_URL ?? "http://127.0.0.1:4200";

// a new id per build: the app compares it with the server's to offer "Reload"
// after a deploy (the desktop app otherwise keeps running the old build)
const buildId = process.env.BUILD_ID ?? Date.now().toString(36);

const nextConfig = {
  env: { NEXT_PUBLIC_BUILD_ID: buildId },
  // NEXT_DIST_DIR lets a production build sit next to a running dev server
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // the floating dev badge sits on top of the account button
  devIndicators: false,
  // stack traces from crash reports (client-errors.log) map back to the source
  productionBrowserSourceMaps: true,
  // Same-origin /api -> Rust server, so the session cookie stays first-party.
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${backend}/api/:path*` }];
  },
};

export default nextConfig;
