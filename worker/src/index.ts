import { env } from "cloudflare:workers";
import { checkStale, deliver, dispatchAlerts, isDaytime } from "./alerts.ts";
import type { PushJob } from "./alerts.ts";
import { CHAINS, ingest, problemWith } from "./listings.ts";
import type { ChainFile } from "./listings.ts";
import { isPushEndpoint, unb64url, vapidPublicKey } from "./push.ts";

const MAX_LISTINGS_BYTES = 1_900_000; // D1 stores at most 2 MB in one value
const MAX_REQUEST_BYTES = 20_000;
const MAX_CINEMAS = 400;

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function readBody(request: Request, max: number): Promise<string> {
	const length = Number(request.headers.get("Content-Length") ?? Number.NaN);
	if (Number.isNaN(length)) {
		throw new HttpError(411, "Content-Length required");
	}
	if (length > max) {
		throw new HttpError(413, "Too large");
	}
	return request.text();
}

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new HttpError(400, "Not valid JSON");
	}
}

const hash = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

async function hasIngestToken(request: Request): Promise<boolean> {
	const [given, expected] = await Promise.all([
		hash(request.headers.get("Authorization") ?? ""),
		hash(`Bearer ${env.INGEST_TOKEN}`),
	]);
	return crypto.subtle.timingSafeEqual(given, expected);
}

async function getListings(request: Request, chain: string): Promise<Response> {
	const row = await env.DB.prepare("SELECT generated, body FROM chains WHERE chain = ?")
		.bind(chain)
		.first<{ generated: string; body: string }>();
	if (!row) {
		return env.ASSETS.fetch(request);
	}
	const headers = {
		"Content-Type": "application/json",
		"Cache-Control": "public, max-age=300",
		ETag: `W/"${row.generated}"`,
	};
	return request.headers.get("If-None-Match") === headers.ETag
		? new Response(null, { status: 304, headers })
		: new Response(row.body, { headers });
}

async function putListings(request: Request, chain: string): Promise<Response> {
	if (!(await hasIngestToken(request))) {
		throw new HttpError(401, "Wrong or missing token");
	}
	const text = await readBody(request, MAX_LISTINGS_BYTES);
	const file = parse(text) as ChainFile;
	const problem = problemWith(file, chain);
	if (problem) {
		throw new HttpError(422, problem);
	}
	const stored = await ingest(file, text);
	console.log({ event: "listings_uploaded", chain, stored, films: file.films.length });
	return Response.json({ stored });
}

const isStrings = (value: unknown, max: number): value is string[] =>
	Array.isArray(value) &&
	value.length <= max &&
	value.every((v) => typeof v === "string" && v.length <= 60);

/** True if the text is base64url for exactly `length` bytes. */
function isKey(value: unknown, length: number): value is string {
	try {
		return typeof value === "string" && unb64url(value).length === length;
	} catch {
		return false;
	}
}

async function subscribe(request: Request): Promise<Response> {
	const input = parse(await readBody(request, MAX_REQUEST_BYTES)) as {
		subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
		cinemas?: unknown;
		genres?: unknown;
		minAge?: unknown;
	} | null;
	const endpoint = input?.subscription?.endpoint;
	const { p256dh, auth } = input?.subscription?.keys ?? {};
	if (
		typeof endpoint !== "string" ||
		endpoint.length > 1000 ||
		!isPushEndpoint(endpoint) ||
		!isKey(p256dh, 65) ||
		!isKey(auth, 16)
	) {
		throw new HttpError(422, "That browser's push service isn't supported");
	}
	const { cinemas, genres, minAge } = input ?? {};
	if (!isStrings(cinemas, MAX_CINEMAS) || !cinemas.length) {
		throw new HttpError(422, `Choose between 1 and ${MAX_CINEMAS} cinemas`);
	}
	if (!isStrings(genres, 30) || !Number.isInteger(minAge)) {
		throw new HttpError(422, "Bad genres or age");
	}

	const id = crypto.randomUUID();
	const row = await env.DB.prepare(
		`INSERT INTO subscriptions (id, endpoint, p256dh, auth, cinemas, genres, min_age, created_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
		 ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
		   cinemas = excluded.cinemas, genres = excluded.genres, min_age = excluded.min_age
		 RETURNING id`,
	)
		.bind(
			id,
			endpoint,
			p256dh,
			auth,
			JSON.stringify(cinemas),
			JSON.stringify(genres),
			minAge,
			new Date().toISOString(),
		)
		.first<{ id: string }>();
	if (row?.id === id) {
		await env.PUSH.send({
			subscription: id,
			title: "CinAlerts is on",
			body: `You'll hear when a re-run is listed at your ${cinemas.length === 1 ? "cinema" : `${cinemas.length} cinemas`}.`,
			url: "/",
		});
	}
	return Response.json({ ok: true });
}

async function unsubscribe(request: Request): Promise<Response> {
	const input = parse(await readBody(request, MAX_REQUEST_BYTES)) as { endpoint?: unknown } | null;
	if (typeof input?.endpoint !== "string") {
		throw new HttpError(422, "endpoint required");
	}
	await env.DB.prepare("DELETE FROM subscriptions WHERE endpoint = ?").bind(input.endpoint).run();
	return Response.json({ ok: true });
}

async function route(request: Request): Promise<Response> {
	const { pathname } = new URL(request.url);
	const { method } = request;
	const chain = /^\/(?:api\/chains\/([a-z]+)|data\/chains\/([a-z]+)\.json)$/.exec(pathname);
	const name = chain?.[1] ?? chain?.[2];
	if (name && CHAINS.includes(name)) {
		if (chain?.[2] && method === "GET") {
			return getListings(request, name);
		}
		if (chain?.[1] && method === "PUT") {
			return putListings(request, name);
		}
	}
	if (pathname === "/api/config" && method === "GET") {
		return Response.json({ vapidPublicKey: vapidPublicKey(env.VAPID_JWK) });
	}
	if (pathname === "/api/subscription" && (method === "PUT" || method === "DELETE")) {
		const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
		if (!(await env.SUBSCRIBE_LIMIT.limit({ key })).success) {
			throw new HttpError(429, "Too many changes, try again in a minute");
		}
		return method === "PUT" ? subscribe(request) : unsubscribe(request);
	}
	throw new HttpError(404, "Not found");
}

export default {
	async fetch(request) {
		try {
			return await route(request);
		} catch (error) {
			if (error instanceof HttpError) {
				return Response.json({ error: error.message }, { status: error.status });
			}
			console.error({ event: "request_failed", error: String(error) });
			return Response.json({ error: "Something went wrong" }, { status: 500 });
		}
	},

	async scheduled(controller) {
		const now = new Date(controller.scheduledTime);
		if (!isDaytime(now)) {
			return;
		}
		// Independent jobs: one failing shouldn't stop the other, but should mark the run as failed.
		const results = await Promise.allSettled([dispatchAlerts(now), checkStale(now)]);
		const failed = results.filter((r) => r.status === "rejected");
		if (failed.length) {
			throw new AggregateError(failed.map((r) => r.reason as unknown));
		}
	},

	async queue(batch) {
		for (const message of batch.messages) {
			try {
				await deliver(message);
			} catch (error) {
				console.error({ event: "push_failed", error: String(error) });
				message.retry();
			}
		}
	},
} satisfies ExportedHandler<Cloudflare.Env, PushJob>;
