// Writes fresh secrets to .env.production.local (git-ignored), ready for `cf deploy --secrets-file`.
// Changing VAPID_JWK later invalidates every existing push subscription, so this never overwrites.
import { randomBytes, webcrypto } from "node:crypto";
import { writeFileSync } from "node:fs";

const topic = process.argv[2];
if (!topic) {
	console.error("usage: npm run secrets -- <ntfy topic for scan warnings>");
	process.exit(1);
}
const { privateKey } = await webcrypto.subtle.generateKey(
	{ name: "ECDSA", namedCurve: "P-256" },
	true,
	["sign", "verify"],
);
const { kty, crv, x, y, d } = await webcrypto.subtle.exportKey("jwk", privateKey);
const file = ".env.production.local";
writeFileSync(
	file,
	`INGEST_TOKEN=${randomBytes(32).toString("base64url")}\n` +
		`VAPID_JWK='${JSON.stringify({ kty, crv, x, y, d })}'\n` +
		`NTFY_TOPIC=${topic}\n`,
	{ flag: "wx", mode: 0o600 },
);
console.log(`Wrote ${file}`);
