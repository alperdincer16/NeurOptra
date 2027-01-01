import type { NextConfig } from 'next';

// Without this, Next.js reports how `dev` and `build` are used to its maker. NeurOptra sends nothing anywhere.
process.env.NEXT_TELEMETRY_DISABLED = '1';

/** Where the FastAPI backend listens, as seen from the Next.js server. */
const API = process.env.NEUROPTRA_API_URL ?? 'http://127.0.0.1:8000';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  experimental: {
    // Volume downloads and report generation can legitimately take longer than the 30 s default.
    proxyTimeout: 300_000,
    // Requests above 10 MB would be cut off on their way to the backend, which sets its own limits.
    proxyClientMaxBodySize: '512mb',
  },
  async rewrites() {
    // In production the reverse proxy routes /api straight to the backend
    // (deploy/nginx). This rewrite keeps development single-origin, which the
    // SameSite=Strict session cookie relies on.
    return [{ source: '/api/:path*', destination: `${API}/api/:path*` }];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
