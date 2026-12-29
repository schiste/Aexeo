import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

const renderSuites = "tests/**/*-render.test.tsx";
// Avoid duplicate fixture workers from AppleDouble resource-fork sidecars.
const exclude = ["**/node_modules/**", "**/dist/**", "**/._*"];

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [emdashPluginTest({ dir: "./tests/fixtures/plugin-host" })],
        test: {
          name: "host",
          // The host compiles the fixture and its type probe before assertions.
          testTimeout: 60_000,
          pool: "forks",
          exclude: [...exclude, renderSuites],
        },
      },
      {
        // React needs a DOM and Node module resolution, outside workerd.
        test: { name: "admin", environment: "jsdom", include: [renderSuites], exclude },
      },
    ],
  },
});
