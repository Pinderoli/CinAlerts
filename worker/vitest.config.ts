import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					INGEST_TOKEN: "test-token",
					NTFY_TOPIC: "test-topic",
					// A throwaway key, used only by these tests.
					VAPID_JWK: JSON.stringify({
						kty: "EC",
						crv: "P-256",
						x: "_jP0qw3qcZFNtVgj9ztUlI9BMG2SBzLbuaWaUyhkgiA",
						y: "Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
						d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
					}),
				},
			},
		}),
	],
});
