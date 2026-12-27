import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { PushJob } from "./src/alerts.ts";

export default defineConfig({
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
			// Placeholder ID, enough for local development. Replace it with the real database's ID.
			DB: bindings.d1({ name: "cinalerts", id: "00000000-0000-4000-8000-000000000001" }),
			PUSH: bindings.queue<PushJob>({ name: "cinalerts-push" }),
			SUBSCRIBE_LIMIT: bindings.rateLimit({
				namespace: "1001",
				simple: { limit: 20, period: 60 },
			}),
			SITE_URL: bindings.text("https://cinalerts.oliverpinder.workers.dev"),
			// Create values for these with `npm run secrets`.
			INGEST_TOKEN: bindings.secret(),
			VAPID_JWK: bindings.secret(),
			NTFY_TOPIC: bindings.secret(),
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
