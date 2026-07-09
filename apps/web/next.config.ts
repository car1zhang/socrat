import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @socrat/shared ships raw TypeScript; let Next compile it.
  transpilePackages: ["@socrat/shared"],
  // Proxy API calls through the web server so a single tunnel (e.g. ngrok on
  // 3030) reaches both the app and the Fastify API.
  async rewrites() {
    const apiOrigin = process.env.API_PROXY_ORIGIN ?? "http://localhost:5050";
    return [{ source: "/api/:path*", destination: `${apiOrigin}/api/:path*` }];
  },
};

export default nextConfig;
