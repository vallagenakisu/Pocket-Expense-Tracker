/** @type {import('next').NextConfig} */
const nextConfig = {
  // Keep `next dev` output separate so a production build cannot replace
  // files that an already-running dev server still expects in `.next`.
  distDir: process.env.NODE_ENV === 'development' ? '.next-dev' : '.next',
  async headers() {
    return [{
      source: '/sw.js',
      headers: [
        { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
        { key: 'Service-Worker-Allowed', value: '/' },
      ],
    }];
  },
};
export default nextConfig;
