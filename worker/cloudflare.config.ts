import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { PushJob } from "./src/alerts.ts";

export default defineConfig({
	accountId: "58eb162acaa3675fc0d142a8f6e5c4ee",
	worker: {
		name: "cinalerts",
		compatibilityDate: "2026-12-17",
		entrypoint,
		workersDev: true,
		// Listings come from D1 (falling back to the copy in docs/data); everything else is static.
		assets: { runWorkerFirst: ["/api/*", "/data/chains/*"] },
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		env: {
			ASSETS: bindings.assets(),
			DB: bindings.d1({ name: "cinalerts", id: "277ff181-c834-425b-933a-af77923ec093" }),
			PUSH: bindings.queue<PushJob>({ name: "cinalerts-push" }),
			SUBSCRIBE_LIMIT: bindings.rateLimit({
				namespace: "1001",
				simple: { limit: 20, period: 60 },
			}),
			SITE_URL: bindings.text("https://cinalerts.oliverpinder.workers.dev"),
			// Create values for these with `npm run secrets`.
			INGEST_TOKEN: bindings.secret(),
			VAPID_JWK: bindings.secret(),
		},
		triggers: [
			triggers.scheduled({ schedule: "*/15 * * * *" }),
			triggers.queue({
				name: "cinalerts-push",
				maxBatchSize: 5,
				maxRetries: 5,
				retryDelay: 300,
			}),
		],
	},
});
