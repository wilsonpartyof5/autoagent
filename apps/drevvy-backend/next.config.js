/** @type {import('next').NextConfig} */
const path = require('path');

const BASE_SECURITY_HEADERS = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
];

// Dealer and admin pages use the App Router, next/font, next/script, and
// inline style attributes. unsafe-inline (and unsafe-eval for the Next
// runtime) keeps those working. frame-ancestors none blocks clickjacking.
const DESK_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https: wss:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
].join('; ');

const DESK_FRAME_HEADERS = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy', value: DESK_CONTENT_SECURITY_POLICY },
];

const nextConfig = {
  poweredByHeader: false,
  eslint: {
    ignoreDuringBuilds: true,
  },
  experimental: {
    optimizePackageImports: ['lucide-react'],
  },
  images: {
    // Exact hosts from src/lib/marketcheck/photos.ts. Credentialed MarketCheck
    // images are served same-origin by /api/inventory/photo; the optimizer
    // may still be asked for the public CDN or those upstream hosts.
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.marketcheck.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'api.marketcheck.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'mc-api.marketcheck.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'marketcheck-prod.apigee.net',
        pathname: '/**',
      },
    ],
  },
  webpack: (config) => {
    config.resolve.alias['@'] = path.resolve(__dirname, 'src');
    return config;
  },
  async headers() {
    return [
      { source: '/:path*', headers: BASE_SECURITY_HEADERS },
      { source: '/dealer', headers: DESK_FRAME_HEADERS },
      { source: '/dealer/:path*', headers: DESK_FRAME_HEADERS },
      { source: '/admin', headers: DESK_FRAME_HEADERS },
      { source: '/admin/:path*', headers: DESK_FRAME_HEADERS },
    ];
  },
};

module.exports = nextConfig;
