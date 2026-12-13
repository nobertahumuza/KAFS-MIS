import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [],
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
  },
  env: {
    NEXTAUTH_URL: process.env.NEXTAUTH_URL || 'http://localhost:3000',
    // NOTE: never put a NEXTAUTH_SECRET fallback here. This repo is public, so
    // a hardcoded fallback would be a published session-signing key: anyone
    // could forge an admin JWT. The value now comes only from the environment
    // (set in Netlify). If it is missing, NextAuth fails loudly instead of
    // silently signing with a known constant.
  },
}

export default nextConfig
