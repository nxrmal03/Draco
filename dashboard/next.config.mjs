/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ["pg"],
  basePath: "/screener",
  // Allow Playwright to isolate the build cache from the normal dev server.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // Allow 127.0.0.1 to access Next.js HMR dev resources during Playwright tests.
  allowedDevOrigins: ["127.0.0.1"],
};

export default nextConfig;
