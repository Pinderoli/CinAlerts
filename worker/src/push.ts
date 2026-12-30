// Web Push: payload encryption (RFC 8291) and VAPID authentication (RFC 8292).

export interface PushTarget {
	endpoint: string;
	p256dh: string;
	auth: string;
}

const encoder = new TextEncoder();
const P256 = { name: "ECDH", namedCurve: "P-256" };

export function b64url(data: ArrayBuffer | Uint8Array<ArrayBuffer>): string {
	const bytes = new Uint8Array(data);
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
}

export function unb64url(text: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
		c.charCodeAt(0),
	);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

async function hkdf(
	salt: Uint8Array<ArrayBuffer>,
	ikm: Uint8Array<ArrayBuffer>,
	info: Uint8Array<ArrayBuffer>,
	length: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt, info },
		key,
		length * 8,
	);
	return new Uint8Array(bits);
}

/** Encrypt a payload for one browser. `salt` and `sender` are only passed by tests. */
export async function encrypt(
	payload: string,
	target: PushTarget,
	salt: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(16)),
	sender?: CryptoKeyPair,
): Promise<Uint8Array<ArrayBuffer>> {
	const keys =
		sender ?? ((await crypto.subtle.generateKey(P256, true, ["deriveBits"])) as CryptoKeyPair);
	const receiverRaw = unb64url(target.p256dh);
	const receiver = await crypto.subtle.importKey("raw", receiverRaw, P256, false, []);
	const senderRaw = new Uint8Array(
		(await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer,
	);
	const shared = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: "ECDH", public: receiver } as unknown as SubtleCryptoDeriveKeyAlgorithm,
			keys.privateKey,
			256,
		),
	);
	const ikm = await hkdf(
		unb64url(target.auth),
		shared,
		concat(encoder.encode("WebPush: info\0"), receiverRaw, senderRaw),
		32,
	);
	const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
	const body = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: nonce },
		key,
		concat(encoder.encode(payload), new Uint8Array([2])), // 2 marks the last record
	);
	const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096
	return concat(
		salt,
		recordSize,
		new Uint8Array([senderRaw.length]),
		senderRaw,
		new Uint8Array(body),
	);
}

/** The public half of the VAPID key, in the form browsers want for `applicationServerKey`. */
export function vapidPublicKey(jwkText: string): string {
	const jwk = JSON.parse(jwkText) as { x: string; y: string };
	return b64url(concat(new Uint8Array([4]), unb64url(jwk.x), unb64url(jwk.y)));
}

export async function vapidHeader(
	endpoint: string,
	jwkText: string,
	subject: string,
): Promise<string> {
	const algorithm = { name: "ECDSA", namedCurve: "P-256" };
	const jwk = JSON.parse(jwkText) as JsonWebKey;
	const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["sign"]);
	const part = (value: unknown) => b64url(encoder.encode(JSON.stringify(value)));
	const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
		aud: new URL(endpoint).origin,
		exp: Math.floor(Date.now() / 1000) + 12 * 3600,
		sub: subject,
	})}`;
	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		encoder.encode(unsigned),
	);
	return `vapid t=${unsigned}.${b64url(signature)}, k=${vapidPublicKey(jwkText)}`;
}

export async function sendPush(
	target: PushTarget,
	payload: string,
	jwkText: string,
	subject: string,
): Promise<Response> {
	return fetch(target.endpoint, {
		method: "POST",
		headers: {
			Authorization: await vapidHeader(target.endpoint, jwkText, subject),
			"Content-Encoding": "aes128gcm",
			"Content-Type": "application/octet-stream",
			TTL: "86400",
		},
		body: await encrypt(payload, target),
		redirect: "manual",
	});
}

const PUSH_HOSTS = [
	"fcm.googleapis.com",
	".push.services.mozilla.com",
	".push.apple.com",
	".notify.windows.com",
];

/** Only the browsers' own push services, so nobody can point the Worker at arbitrary URLs. */
export function isPushEndpoint(value: string): boolean {
	const url = URL.parse(value);
	if (url?.protocol !== "https:" || url.port !== "") {
		return false;
	}
	return PUSH_HOSTS.some((h) =>
		h.startsWith(".") ? url.hostname.endsWith(h) : url.hostname === h,
	);
}
