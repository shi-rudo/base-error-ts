import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";

// Runs the suite on JavaScriptCore through Bun (`bunx --bun vitest`), to catch
// what V8 accepts. examples.test.ts stays on Node: it starts the Express and
// Nest examples through npx tsx, so it tests those frameworks, not the
// library on Bun.
export default mergeConfig(
  base,
  defineConfig({
    test: {
      exclude: ["src/__tests__/examples.test.ts"],
    },
  }),
);
