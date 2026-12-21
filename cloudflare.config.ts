import { defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "koku-timer",
    compatibilityDate: "2026-12-17",
    entrypoint,
    exports: {
      default: exports.worker(),
      TimerRoom: exports.durableObject({ storage: "sqlite" }),
    },
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
  },
});
