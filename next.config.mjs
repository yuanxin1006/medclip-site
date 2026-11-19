/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  env: {
    NEXT_PUBLIC_MEDCLIP_ACCEPTANCE_INPUT_HYDRATION:
      process.env.NEXT_PUBLIC_MEDCLIP_ACCEPTANCE_INPUT_HYDRATION === "1" ? "1" : "0",
  },
  webpack(config, { dev }) {
    if (!dev) {
      // Preserve the published build guard: the worker uses explicit,
      // hash-checked WASM URLs, so the bundled 21.6 MB duplicate is unused.
      config.module.rules.push({
        test: /ort-wasm-simd-threaded\.jsep\.wasm$/,
        type: "asset/resource",
        generator: { emit: false },
      });
    }
    return config;
  },
  images: {
    unoptimized: true
  },
  poweredByHeader: false
};

export default nextConfig;
