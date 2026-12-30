import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import {
	b64url,
	encrypt,
	isPushEndpoint,
	unb64url,
	vapidHeader,
	vapidPublicKey,
} from "../src/push.ts";

it("encrypts the RFC 8291 example to the published bytes", async () => {
	const jwk = JSON.parse(env.VAPID_JWK) as JsonWebKey;
	const { d: _, ...publicJwk } = jwk;
	const algorithm = { name: "ECDH", namedCurve: "P-256" };
	const sender = {
		privateKey: await crypto.subtle.importKey("jwk", jwk, algorithm, true, ["deriveBits"]),
		publicKey: await crypto.subtle.importKey("jwk", publicJwk, algorithm, true, []),
	};
	const target = {
		endpoint: "https://push.example.net/x",
		p256dh:
			"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
		auth: "BTBZMqHH6r4Tts7J_aSIgg",
	};
	const out = await encrypt(
		"When I grow up, I want to be a watermelon",
		target,
		unb64url("DGv6ra1nlYgDCS1FRnbzlw"),
		sender,
	);
	expect(b64url(out)).toBe(
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
	);
});

it("signs a VAPID token that verifies with the advertised key", async () => {
	const header = await vapidHeader(
		"https://web.push.apple.com/abc",
		env.VAPID_JWK,
		"https://example.com",
	);
	const [, token = "", k = ""] = /^vapid t=(.+), k=(.+)$/.exec(header) ?? [];
	expect(k).toBe(vapidPublicKey(env.VAPID_JWK));
	const [head, claims = "", signature = ""] = token.split(".");
	const key = await crypto.subtle.importKey(
		"raw",
		unb64url(k),
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	);
	const valid = await crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		unb64url(signature),
		new TextEncoder().encode(`${head}.${claims}`),
	);
	expect(valid).toBe(true);
	expect(JSON.parse(new TextDecoder().decode(unb64url(claims)))).toMatchObject({
		aud: "https://web.push.apple.com",
		sub: "https://example.com",
	});
});

it("only accepts real push services", () => {
	expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
	expect(isPushEndpoint("https://web.push.apple.com/x")).toBe(true);
	expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
	expect(isPushEndpoint("http://fcm.googleapis.com/x")).toBe(false);
	expect(isPushEndpoint("https://evil.example/?fcm.googleapis.com")).toBe(false);
	expect(isPushEndpoint("https://evilpush.apple.com.example/x")).toBe(false);
	expect(isPushEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
});
