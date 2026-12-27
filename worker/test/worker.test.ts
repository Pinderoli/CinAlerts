import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import schema from "../migrations/0001_init.sql?raw";
import { checkStale, dispatchAlerts, isDaytime } from "../src/alerts.ts";
import type { PushJob } from "../src/alerts.ts";
import worker from "../src/index.ts";

const HOUR = 3_600_000;
const NOON = Date.parse("2026-12-20T12:00:00Z");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";
const KEYS = {
	p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
	auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

let sent: PushJob[];

beforeEach(async () => {
	vi.useFakeTimers({ now: NOON, toFake: ["Date"] });
	const statements = schema
		.replaceAll(/--.*$/gm, "")
		.split(";")
		.filter((s) => s.trim());
	await env.DB.batch(
		["chains", "sightings", "pending", "subscriptions"].map((t) =>
			env.DB.prepare(`DROP TABLE IF EXISTS ${t}`),
		),
	);
	await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
	sent = [];
	vi.spyOn(env.PUSH, "send").mockImplementation(async (body) => {
		sent.push(body);
		return {} as QueueSendResponse;
	});
	vi.spyOn(env.PUSH, "sendBatch").mockImplementation(async (messages) => {
		sent.push(...[...messages].map((m) => m.body));
		return {} as QueueSendBatchResponse;
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const film = (key: string, title: string, cinemas: string[], extra = {}) => ({
	key,
	title,
	year: 1979,
	age_years: 47,
	genres: ["Horror"],
	showings: Object.fromEntries(cinemas.map((c) => [c, [["2026-12-24T19:30:00", "https://x"]]])),
	...extra,
});
const file = (films: unknown[], generated = new Date().toISOString()) => ({
	chain: "odeon",
	name: "Odeon",
	generated,
	cinemas: [
		{ id: "odeon:1", name: "Leicester" },
		{ id: "odeon:2", name: "Acton" },
	],
	films,
});
const call = (method: string, path: string, body?: unknown, token = "test-token") => {
	const text = body === undefined ? undefined : JSON.stringify(body);
	return exports.default.fetch(`https://site.example${path}`, {
		method,
		body: text,
		headers: {
			Authorization: `Bearer ${token}`,
			...(text ? { "Content-Length": String(text.length) } : null),
		},
	});
};
const upload = async (films: unknown[]) => {
	const r = await call("PUT", "/api/chains/odeon", file(films));
	expect(r.status).toBe(200);
	return r.json();
};
const subscribe = (extra = {}) =>
	call("PUT", "/api/subscription", {
		subscription: { endpoint: ENDPOINT, keys: KEYS },
		cinemas: ["odeon:1"],
		genres: [],
		minAge: 1,
		...extra,
	});
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** Everything the scheduled job would send ten minutes after the last upload. */
const dispatch = async () => {
	sent = [];
	advance(HOUR / 6);
	await dispatchAlerts(new Date());
	return sent;
};

it("rejects uploads without the token and bad files", async () => {
	expect((await call("PUT", "/api/chains/odeon", file([]), "wrong")).status).toBe(401);
	expect((await call("PUT", "/api/chains/vue", file([]))).status).toBe(422);
	expect((await call("PUT", "/api/chains/odeon", { ...file([]), cinemas: [] })).status).toBe(422);
	expect((await call("PUT", "/api/chains/nope", file([]))).status).toBe(404);
});

it("serves uploaded listings and ignores older uploads", async () => {
	await upload([film("tt1", "Alien", ["odeon:1"])]);
	const old = await call("PUT", "/api/chains/odeon", file([], "2026-12-01T00:00:00+00:00"));
	expect(await old.json()).toEqual({ stored: false });
	const r = await call("GET", "/data/chains/odeon.json");
	expect((await r.json<{ films: unknown[] }>()).films).toHaveLength(1);
});

it("alerts once for a new re-run at a chosen cinema, and not for the first upload", async () => {
	await upload([film("tt1", "Alien", ["odeon:1"])]);
	expect((await subscribe()).status).toBe(200);
	expect(sent).toMatchObject([{ title: "CinAlerts is on" }]);
	expect(await dispatch()).toEqual([]);

	advance(24 * HOUR);
	const films = [film("tt1", "Alien", ["odeon:1"]), film("tt2", "Jaws", ["odeon:1", "odeon:2"])];
	await upload(films);
	await dispatchAlerts(new Date());
	expect(sent).toHaveLength(0); // still settling
	expect(await dispatch()).toMatchObject([
		{
			title: "Back in cinemas: Jaws (1979)",
			body: "Odeon Leicester: Thu 24 Dec, 19:30",
			url: "/#tt2",
		},
	]);
	expect(await dispatch()).toEqual([]);

	advance(24 * HOUR);
	await upload(films);
	expect(await dispatch()).toEqual([]);
});

it("alerts again when a film returns after 30 days", async () => {
	await upload([film("tt1", "Alien", ["odeon:1"])]);
	await subscribe();
	advance(10 * 24 * HOUR);
	await upload([]);
	advance(10 * 24 * HOUR);
	await upload([film("tt1", "Alien", ["odeon:1"])]);
	expect(await dispatch()).toEqual([]);
	advance(31 * 24 * HOUR);
	await upload([film("tt1", "Alien", ["odeon:1"])]);
	expect(await dispatch()).toHaveLength(1);
});

it("groups several films into one notification and applies age and genre choices", async () => {
	await upload([]);
	await subscribe({ genres: ["Horror"], minAge: 10 });
	advance(HOUR);
	await upload([
		film("tt1", "Alien", ["odeon:1"]),
		film("tt2", "Unknown genre", ["odeon:1"], { genres: [], year: null }),
		film("tt3", "Too new", ["odeon:1"], { age_years: 3 }),
		film("tt4", "Musical", ["odeon:1"], { genres: ["Musical"] }),
		film("tt5", "Elsewhere", ["odeon:2"]),
	]);
	expect(await dispatch()).toMatchObject([
		{
			title: "2 re-runs near you",
			body: "Alien (1979): Odeon Leicester\nUnknown genre: Odeon Leicester",
		},
	]);
});

it("updates preferences in place and unsubscribes", async () => {
	await subscribe();
	await subscribe({ cinemas: ["odeon:2"] });
	expect(sent).toHaveLength(1); // welcomed once
	const rows = await env.DB.prepare("SELECT cinemas FROM subscriptions").all();
	expect(rows.results).toEqual([{ cinemas: '["odeon:2"]' }]);
	await call("DELETE", "/api/subscription", { endpoint: ENDPOINT });
	expect((await env.DB.prepare("SELECT * FROM subscriptions").all()).results).toEqual([]);
});

it("refuses bad subscriptions", async () => {
	const bad = { subscription: { endpoint: "https://evil.example/x", keys: KEYS } };
	expect((await subscribe(bad)).status).toBe(422);
	expect((await subscribe({ cinemas: [] })).status).toBe(422);
	expect((await subscribe({ minAge: "x" })).status).toBe(422);
	expect((await call("PUT", "/api/subscription", null)).status).toBe(422);
});

it.each([
	[201, { retried: false, remaining: 1 }],
	[410, { retried: false, remaining: 0 }],
	[503, { retried: true, remaining: 1 }],
])("handles a %i from the push service", async (status, expected) => {
	await subscribe();
	const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
	const retry = vi.fn();
	await worker.queue({ messages: [{ body: sent[0], retry }] } as unknown as MessageBatch<PushJob>);
	expect(fetched).toHaveBeenCalledWith(ENDPOINT, expect.anything());
	const rows = await env.DB.prepare("SELECT id FROM subscriptions").all();
	expect({ retried: retry.mock.calls.length > 0, remaining: rows.results.length }).toEqual(
		expected,
	);
});

it("warns the owner once when a chain goes stale, retrying if that fails, and again on recovery", async () => {
	await upload([]);
	const fetched = vi.spyOn(globalThis, "fetch");
	const messages = () =>
		fetched.mock.calls.map(
			([, init]) => (JSON.parse(init?.body as string) as { message: string }).message,
		);
	await checkStale(new Date());
	expect(messages()).toEqual([]);

	advance(37 * HOUR);
	fetched.mockResolvedValueOnce(new Response(null, { status: 429 }));
	await checkStale(new Date());
	fetched.mockImplementation(async () => new Response("{}"));
	await checkStale(new Date());
	await checkStale(new Date());
	expect(messages()).toEqual(Array(2).fill("odeon: no update since 2026-12-20"));

	await upload([]);
	await checkStale(new Date());
	expect(messages().at(-1)).toBe("odeon: updating again");
});

it("only sends during the UK day, including in summer time", () => {
	expect(isDaytime(new Date("2026-12-20T07:59:00Z"))).toBe(false);
	expect(isDaytime(new Date("2026-12-20T08:00:00Z"))).toBe(true);
	expect(isDaytime(new Date("2026-07-20T07:00:00Z"))).toBe(true);
	expect(isDaytime(new Date("2026-07-20T20:00:00Z"))).toBe(false);
});
