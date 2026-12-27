/** @type {import('next').NextConfig} */
const backend = process.env.BACKEND_URL ?? "http://127.0.0.1:4200";

// a new id per build: the app compares it with the server's to offer "Reload"
// after a deploy (the desktop app otherwise keeps running the old build)
const buildId = process.env.BUILD_ID ?? Date.now().toString(36);

// Pages only: /api answers set their own. LiveKit and link-preview pictures
// live on addresses this build doesn't know, hence the open connect/img lists.
const csp = [
  "default-src 'self'",
  // Next.js starts pages with inline scripts; its dev server also needs eval
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' ws: wss: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(self), microphone=(self), display-capture=(self), geolocation=()" },
];

const nextConfig = {
  env: { NEXT_PUBLIC_BUILD_ID: buildId },
  // NEXT_DIST_DIR lets a production build sit next to a running dev server
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // the floating dev badge sits on top of the account button
  devIndicators: false,
  // stack traces from crash reports (client-errors.log) map back to the source
  // the server image (deploy/web.Dockerfile) carries only what it needs
  output: process.env.STANDALONE ? "standalone" : undefined,
  productionBrowserSourceMaps: true,
  async headers() {
    return [{ source: "/((?!api/).*)", headers: securityHeaders }];
  },
  // Same-origin /api -> Rust server, so the session cookie stays first-party.
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${backend}/api/:path*` }];
  },
};

export default nextConfig;
