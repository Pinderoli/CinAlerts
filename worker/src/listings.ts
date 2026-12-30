import { env } from "cloudflare:workers";
import type { PendingDetail } from "./alerts.ts";

// "test" is temporary, for trying out alerts.
export const CHAINS = ["odeon", "cineworld", "vue", "picturehouse", "everyman", "curzon", "test"];
/** Alert again if a film disappears from a cinema for this long and comes back. */
const REALERT_DAYS = 30;
const DAY_MS = 86_400_000;

export interface ChainFile {
	chain: string;
	name: string;
	generated: string;
	cinemas: { id: string; name: string }[];
	films: {
		key: string;
		title: string;
		year: number | null;
		age_years: number | null;
		genres: string[];
		showings: Record<string, [string, string][]>;
	}[];
}

/** Returns what is wrong with an upload, or null if it looks like a complete scan of `chain`. */
export function problemWith(file: ChainFile, chain: string): string | null {
	if (file?.chain !== chain) {
		return "chain doesn't match the URL";
	}
	const generated = Date.parse(file.generated);
	if (Number.isNaN(generated) || generated > Date.now() + 5 * 60_000) {
		return "bad generated time";
	}
	if (!Array.isArray(file.cinemas) || !file.cinemas.length || !Array.isArray(file.films)) {
		return "no cinemas or films";
	}
	return null;
}

/** Store a chain's listings and note which re-runs are new. Returns false if we have newer data. */
export async function ingest(file: ChainFile, body: string): Promise<boolean> {
	const generated = new Date(file.generated).toISOString();
	const current = await env.DB.prepare("SELECT generated FROM chains WHERE chain = ?")
		.bind(file.chain)
		.first<{ generated: string }>();
	if (current && current.generated >= generated) {
		return false;
	}

	const names = new Map(file.cinemas.map((c) => [c.id, c.name]));
	const pairs = file.films.flatMap((film) =>
		Object.entries(film.showings).map(([cinema, shows]) => {
			const detail: PendingDetail = {
				title: film.title,
				year: film.year,
				age: film.age_years,
				genres: film.genres,
				cinema: `${file.name} ${names.get(cinema) ?? cinema}`,
				start: shows[0]?.[0] ?? "",
			};
			return { film: film.key, cinema, detail: JSON.stringify(detail) };
		}),
	);
	const json = JSON.stringify(pairs);
	const daysAgo = (days: number) => new Date(Date.parse(generated) - days * DAY_MS).toISOString();

	const findNew = env.DB.prepare(
		`INSERT INTO pending (film_key, cinema_id, detail, queued_at)
		 SELECT p.value ->> 'film', p.value ->> 'cinema', p.value ->> 'detail', ?2
		 FROM json_each(?1) p
		 LEFT JOIN sightings s
		   ON s.film_key = p.value ->> 'film' AND s.cinema_id = p.value ->> 'cinema'
		 WHERE s.film_key IS NULL OR s.last_seen < ?3
		 ON CONFLICT DO NOTHING`,
	).bind(json, new Date().toISOString(), daysAgo(REALERT_DAYS));

	// One transaction, so a failure can't mark a film as seen without queueing its alert.
	await env.DB.batch([
		// The first upload of a chain is all "new"; that's a starting point, not news.
		...(current ? [findNew] : []),
		env.DB.prepare(
			`INSERT INTO sightings (film_key, cinema_id, last_seen)
			 SELECT p.value ->> 'film', p.value ->> 'cinema', ?2 FROM json_each(?1) p WHERE true
			 ON CONFLICT DO UPDATE SET last_seen = excluded.last_seen`,
		).bind(json, generated),
		env.DB.prepare("DELETE FROM sightings WHERE last_seen < ?").bind(daysAgo(REALERT_DAYS * 4)),
		env.DB.prepare(
			`INSERT INTO chains (chain, generated, body) VALUES (?1, ?2, ?3)
			 ON CONFLICT DO UPDATE SET generated = excluded.generated, body = excluded.body`,
		).bind(file.chain, generated, body),
	]);
	return true;
}
