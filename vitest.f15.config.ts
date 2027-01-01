import { defineConfig, mergeConfig } from "vitest/config";
import root from "./vitest.config";

export default mergeConfig(
  root,
  defineConfig({
    test: {
      coverage: {
        provider: "v8",
        // Production handlers live under tests/ci-suite. The default Vitest
        // exclusions omit that entire tree even with an explicit include.
        exclude: ["**/*.test.ts", "**/*.test.tsx"],
        include: [
          "tests/ci-suite/*_adapter.ts",
          "tests/ci-suite/*_schema.ts",
          "tests/ci-suite/*_service.ts",
          "tests/ci-suite/contract_documents.ts",
          "src/server/prod/module_registry.ts",
          "src/server/prod/routes/f15_route.ts",
        ],
        reporter: ["text", "json-summary"],
        thresholds: { lines: 85 },
      },
    },
  }),
);
