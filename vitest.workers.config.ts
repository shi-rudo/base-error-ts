import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// Runs the runtime-pure test suite on the real Workers runtime (workerd via
// miniflare), to catch edge incompatibilities that Node accepts. Nine files
// stay on Node, because the Workers runtime has no child_process, no node:vm,
// no Node logger and no file system for the compiler:
// - examples.test.ts shells out through child_process and fs.
// - cross-realm.test.ts builds a second realm with node:vm.
// - pino-setup.test.ts runs pino, a Node logger.
// - compiler-message.test.ts runs the TypeScript compiler.
// - verify-tag-is-main-tip.test.ts runs git through child_process.
// - repository-conventions.test.ts lists files through git and parses them.
// - commit-msg-hook.test.ts runs the git hook through child_process.
// - skill-examples.test.ts runs the type check of the skill through child_process.
// - workflows.test.ts reads the workflow files.
export default defineConfig({
  plugins: [cloudflareTest({ miniflare: { compatibilityDate: "2024-09-01" } })],
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    exclude: [
      "src/__tests__/examples.test.ts",
      "src/__tests__/cross-realm.test.ts",
      "src/__tests__/pino-setup.test.ts",
      "src/__tests__/compiler-message.test.ts",
      "src/__tests__/verify-tag-is-main-tip.test.ts",
      "src/__tests__/repository-conventions.test.ts",
      "src/__tests__/commit-msg-hook.test.ts",
      "src/__tests__/skill-examples.test.ts",
      "src/__tests__/workflows.test.ts",
    ],
  },
});
