import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @socrat/shared ships raw TypeScript; let Next compile it.
  transpilePackages: ["@socrat/shared"],
};

export default nextConfig;
