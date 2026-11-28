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
    ],
  },
};

export default nextConfig;
