import type { NextConfig } from 'next';
import { getAllowedOrigins } from './src/lib/security/config';
import { buildSecurityHeaders } from './src/lib/security/headers';

const securityHeaders = buildSecurityHeaders({
  isProduction: process.env.NODE_ENV === 'production',
});

const allowedOriginHosts = getAllowedOrigins()
  .map((origin) => {
    try {
      return new URL(origin).host;
    } catch {
      return null;
    }
  })
  .filter((host): host is string => Boolean(host));

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  reactStrictMode: true,
  typescript: {
    ignoreBuildErrors: false,
  },
  serverExternalPackages: ['ioredis', '@prisma/adapter-better-sqlite3', 'better-sqlite3'],
  experimental: {
    serverActions: {
      bodySizeLimit: '1mb',
      ...(allowedOriginHosts.length > 0 ? { allowedOrigins: allowedOriginHosts } : {}),
    },
  },
  images: {
    dangerouslyAllowSVG: false,
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: Object.entries(securityHeaders).map(([key, value]) => ({
          key,
          value,
        })),
      },
    ];
  },
};

export default nextConfig;
