import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingExcludes: {
    "*": [
      "./desktop/**",
      "./.git/**",
      "./orcaslicer/**",
      "./docs/**",
      "./node_modules/electron/**",
      "./node_modules/electron-builder/**",
      "./node_modules/playwright/**",
      "./node_modules/playwright-core/**",
    ],
  },
};

export default nextConfig;
