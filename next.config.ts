import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // `pg` opens real sockets and loads native-ish internals; let Node require it
  // directly instead of bundling it into the server build.
  serverExternalPackages: ['pg'],
  turbopack: {
    // Pin the workspace root, otherwise Turbopack walks up to the home directory
    // looking for a lockfile and traces far more than this project.
    root: import.meta.dirname,
  },
};

export default nextConfig;
