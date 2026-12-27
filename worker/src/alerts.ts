import { env } from "cloudflare:workers";
import { sendPush } from "./push.ts";

export interface PushJob {
	subscription: string;
	title: string;
	body: string;
	url: string;
}

export interface PendingDetail {
	title: string;
	year: number | null;
	age: number | null;
	genres: string[];
	cinema: string;
	start: string;
}

export interface Pending extends PendingDetail {
	film: string;
	cinemaId: string;
}

export interface Preferences {
	cinemas: string[];
	genres: string[];
	minAge: number;
}

interface Subscription {
	id: string;
	endpoint: string;
	p256dh: string;
	auth: string;
	cinemas: string;
	genres: string;
	min_age: number;
}

const SETTLE_MS = 5 * 60_000;
const STALE_MS = 36 * 3_600_000;
const MAX_LINES = 6;

const londonHour = new Intl.DateTimeFormat("en-GB", {
	hour: "numeric",
	hourCycle: "h23",
	timeZone: "Europe/London",
});
/** Showing times are UK local times without an offset, so format them without converting. */
const showing = new Intl.DateTimeFormat("en-GB", {
	weekday: "short",
	day: "numeric",
	month: "short",
	hour: "2-digit",
	minute: "2-digit",
	timeZone: "UTC",
});

export function isDaytime(now: Date): boolean {
	const hour = Number(londonHour.format(now));
	return hour >= 8 && hour < 21;
}

const limit = (lines: string[]) =>
	lines.length > MAX_LINES
		? [...lines.slice(0, MAX_LINES), `+${lines.length - MAX_LINES} more`]
		: lines;

/** The single notification one person gets for a set of new re-runs, or null if none match. */
export function compose(
	pending: Pending[],
	prefs: Preferences,
): Omit<PushJob, "subscription"> | null {
	const cinemas = new Set(prefs.cinemas);
	const genres = new Set(prefs.genres);
	const films = new Map<string, Pending[]>();
	for (const p of pending) {
		// Films with no known genre or age still count: better a stray alert than a missed one.
		const wrongGenre = genres.size && p.genres.length && !p.genres.some((g) => genres.has(g));
		if (!cinemas.has(p.cinemaId) || wrongGenre || (p.age !== null && p.age < prefs.minAge)) {
			continue;
		}
		films.set(p.film, [...(films.get(p.film) ?? []), p]);
	}
	const list = [...films.values()];
	const first = list[0]?.[0];
	if (!first) {
		return null;
	}
	const label = (p: Pending) => (p.year ? `${p.title} (${p.year})` : p.title);

	if (list.length === 1) {
		const lines = (list[0] ?? []).map((p) =>
			p.start ? `${p.cinema}: ${showing.format(new Date(`${p.start.slice(0, 19)}Z`))}` : p.cinema,
		);
		return {
			title: `Back in cinemas: ${label(first)}`,
			body: limit(lines).join("\n"),
			url: `/#${encodeURIComponent(first.film)}`,
		};
	}
	const lines = list.map((venues) => {
		const [p, ...others] = venues as [Pending, ...Pending[]];
		return `${label(p)}: ${p.cinema}${others.length ? ` +${others.length}` : ""}`;
	});
	return { title: `${list.length} re-runs near you`, body: limit(lines).join("\n"), url: "/" };
}

/** Turn new re-runs into one queued notification per person. */
export async function dispatchAlerts(now: Date): Promise<void> {
	const { results } = await env.DB.prepare("SELECT * FROM pending ORDER BY queued_at").all<{
		film_key: string;
		cinema_id: string;
		detail: string;
		queued_at: string;
	}>();
	const newest = results.at(-1)?.queued_at;
	// Chains upload one after another. Wait for a run to finish so people get one alert, not six.
	if (!newest || Date.parse(newest) > now.getTime() - SETTLE_MS) {
		return;
	}
	const pending = results.map((r): Pending => ({
		...(JSON.parse(r.detail) as PendingDetail),
		film: r.film_key,
		cinemaId: r.cinema_id,
	}));
	const subs = await env.DB.prepare("SELECT * FROM subscriptions").all<Subscription>();
	const jobs = subs.results.flatMap((s) => {
		const message = compose(pending, {
			cinemas: JSON.parse(s.cinemas) as string[],
			genres: JSON.parse(s.genres) as string[],
			minAge: s.min_age,
		});
		return message ? [{ body: { subscription: s.id, ...message } }] : [];
	});
	for (let i = 0; i < jobs.length; i += 100) {
		await env.PUSH.sendBatch(jobs.slice(i, i + 100));
	}
	await env.DB.prepare("DELETE FROM pending WHERE queued_at <= ?").bind(newest).run();
	console.log({
		event: "alerts_dispatched",
		new_reruns: pending.length,
		notifications: jobs.length,
	});
}

export async function deliver(message: Message<PushJob>): Promise<void> {
	const { subscription, ...content } = message.body;
	const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ?")
		.bind(subscription)
		.first<Subscription>();
	if (!sub) {
		return;
	}
	const response = await sendPush(sub, JSON.stringify(content), env.VAPID_JWK, env.SITE_URL);
	await response.body?.cancel();
	if (response.status === 404 || response.status === 410) {
		await env.DB.prepare("DELETE FROM subscriptions WHERE id = ?").bind(sub.id).run();
		console.log({ event: "subscription_expired" });
	} else if (response.status === 429 || response.status >= 500) {
		message.retry();
	} else if (!response.ok) {
		console.error({
			event: "push_rejected",
			status: response.status,
			host: new URL(sub.endpoint).hostname,
		});
	}
}

/** Tell the owner, once, when a chain's data stops updating, and again when it recovers. */
export async function checkStale(now: Date): Promise<void> {
	const { results } = await env.DB.prepare(
		"SELECT chain, generated, stale_alerted FROM chains ORDER BY chain",
	).all<{ chain: string; generated: string; stale_alerted: number }>();
	const isStale = (r: { generated: string }) => now.getTime() - Date.parse(r.generated) > STALE_MS;
	const changed = results.filter((r) => isStale(r) !== Boolean(r.stale_alerted));
	if (!changed.length) {
		return;
	}
	const lines = changed.map((r) =>
		isStale(r)
			? `${r.chain}: no update since ${r.generated.slice(0, 10)}`
			: `${r.chain}: updating again`,
	);
	const response = await fetch("https://ntfy.sh", {
		method: "POST",
		body: JSON.stringify({
			topic: env.NTFY_TOPIC,
			title: "CinAlerts scan status",
			message: lines.join("\n"),
			click: env.SITE_URL,
		}),
	});
	await response.body?.cancel();
	if (!response.ok) {
		// Leave the flags alone so the next run tries again.
		console.error({ event: "owner_alert_failed", status: response.status, lines });
		return;
	}
	await env.DB.batch(
		changed.map((r) =>
			env.DB.prepare("UPDATE chains SET stale_alerted = ? WHERE chain = ?").bind(
				Number(isStale(r)),
				r.chain,
			),
		),
	);
}
