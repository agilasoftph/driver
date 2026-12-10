import path from "node:path";
import { defineConfig } from "vitest/config";

// Loaded only by the profile-picker auth tests. The app sources import `@/`.
export default defineConfig({
  root: path.resolve(__dirname, ".."),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, ".."),
    },
  },
  esbuild: {
    jsx: "automatic",
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    testTimeout: 20000,
  },
});
