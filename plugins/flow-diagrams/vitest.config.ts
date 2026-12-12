import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = dirname(fileURLToPath(import.meta.url));

// A shell that exports NODE_ENV=production would resolve React's production
// build; keep tests deterministic regardless of the caller's environment.
process.env.NODE_ENV = "test";

export default defineConfig({
  resolve: {
    // Mirrors `paths: { "@/*": ["./*"] }` from tsconfig.json (vitest does not
    // read tsconfig paths the way esbuild does during `bb plugin build`).
    alias: { "@": rootDir },
  },
  test: {
    name: "bb-plugin-flow-diagrams",
    environment: "node",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    testTimeout: 20_000,
  },
});
