import { defineConfig, mergeConfig } from "vitest/config";
import root from "./vitest.config";
export default mergeConfig(
  root,
  defineConfig({
    test: {
      fileParallelism: false,
      coverage: {
        provider: "v8",
        include: [
          "telemetry/otel/otlp.ts",
          "{auth,ai,api,telemetry,integrations,core,billing,preview}/**/*_{service,schema,adapter}.ts",
          "src/server/prod/{feature_http,module_registry}.ts",
          "src/server/prod/routes/f*_route.ts",
        ],
        exclude: ["**/*.test.ts", "**/*.test.tsx"],
        reporter: ["text", "json-summary"],
        thresholds: { lines: 85 },
      },
    },
  }),
);
