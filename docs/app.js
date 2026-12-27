const CHAIN_ORDER = ["odeon", "cineworld", "vue", "picturehouse", "everyman", "curzon"];
const VISIBLE_VENUES = 3;
const VISIBLE_TIMES = 6;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem("cinalerts:" + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("cinalerts:" + k, JSON.stringify(v)); } catch {} },
};

const state = {
  q: "",
  age: store.get("age", 1),
  mine: store.get("mine", false),
  myCinemas: new Set(store.get("cinemas", [])),
  chains: new Set(),
  genres: new Set(),
};

let data, cinemas, cinemaById;

const dayFmt = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
function fmtTime(iso) {
  const d = new Date(iso);
  return `${dayFmt.format(d)} ${iso.slice(11, 16)}`;
}

function chainName(c) { return data.chains[c]?.name ?? c; }

// Each chain's data is a separate file, written by whichever machine could reach that chain.
async function loadChains() {
  const files = await Promise.all(CHAIN_ORDER.map((c) =>
    fetch(`data/chains/${c}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null)));
  const films = new Map();
  const out = { chains: {}, films: [], days_ahead: 0, generated: null };
  const cinemas = [];
  for (const f of files.filter(Boolean)) {
    out.chains[f.chain] = { name: f.name, generated: f.generated };
    out.days_ahead = Math.max(out.days_ahead, f.days_ahead);
    if (!out.generated || f.generated > out.generated) out.generated = f.generated;
    cinemas.push(...f.cinemas);
    for (const film of f.films) {
      const seen = films.get(film.key);
      if (seen) {
        Object.assign(seen.showings, film.showings);
        seen.listed_as = [...new Set([...seen.listed_as, ...film.listed_as])];
        seen.genres = [...new Set([...seen.genres, ...film.genres])].sort();
      } else {
        films.set(film.key, { ...film, showings: { ...film.showings } });
      }
    }
  }
  out.films = [...films.values()].sort((a, b) => firstShow(a).localeCompare(firstShow(b)) || a.title.localeCompare(b.title));
  return [out, cinemas];
}

const firstShow = (f) => Object.values(f.showings).map((s) => s[0][0]).sort()[0];
const STALE_MS = 36 * 3600 * 1000;
const fmtDate = (iso) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

async function load() {
  [data, cinemas] = await loadChains();
  if (!data.films.length && !cinemas.length) throw new Error("no data yet");
  cinemaById = Object.fromEntries(cinemas.map((c) => [c.id, c]));

  $("#updated").textContent = `Updated ${fmtDate(data.generated)}`;
  $("#age").value = String(state.age);
  $("#mine").checked = state.mine;

  const stale = (c) => Date.now() - new Date(data.chains[c].generated) > STALE_MS;
  const chains = CHAIN_ORDER.filter((c) => data.chains[c]);
  $("#chains").innerHTML = chains.map((c) =>
    `<button class="chip${stale(c) ? " down" : ""}" data-chain="${c}" aria-pressed="false" title="Updated ${fmtDate(data.chains[c].generated)}">${esc(chainName(c))}</button>`
  ).join("");
  const genres = [...new Set(data.films.flatMap((f) => f.genres))].sort();
  $("#genres").innerHTML = genres.map((g) => `<button class="chip" data-genre="${esc(g)}" aria-pressed="false">${esc(g)}</button>`).join("");

  const old = chains.filter(stale).map((c) => `${chainName(c)} (${fmtDate(data.chains[c].generated)})`);
  $("#status").textContent = old.length ? `Not updated recently: ${old.join(", ")}` : `All ${chains.length} chains up to date`;

  updatePickCount();
  render();
  if (location.hash) followHash();
}

function filmMatches(f) {
  if (state.q && !(f.title + " " + f.listed_as.join(" ")).toLowerCase().includes(state.q)) return false;
  if (f.age_years != null && f.age_years < state.age) return false;
  if (f.age_years == null && state.age > 1) return false;
  if (state.genres.size && !f.genres.some((g) => state.genres.has(g))) return false;
  return true;
}

function venueMatches(cid) {
  const c = cinemaById[cid];
  if (!c) return false;
  if (state.chains.size && !state.chains.has(c.chain)) return false;
  if (state.mine && !state.myCinemas.has(cid)) return false;
  return true;
}

function render() {
  // Showings are local UK times without an offset; compare as strings in the same format.
  const now = new Date();
  const nowLocal = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  const out = [];
  let shownVenues = 0;
  for (const f of data.films) {
    if (!filmMatches(f)) continue;
    const venues = Object.entries(f.showings)
      .filter(([cid]) => venueMatches(cid))
      .map(([cid, shows]) => [cid, shows.filter(([t]) => t >= nowLocal)])
      .filter(([, shows]) => shows.length);
    if (!venues.length) continue;
    venues.sort((a, b) => (state.myCinemas.has(b[0]) - state.myCinemas.has(a[0])) || a[1][0][0].localeCompare(b[1][0][0]));
    shownVenues += venues.length;
    out.push(filmCard(f, venues));
  }
  $("#films").innerHTML = out.join("") || `<p class="empty">${state.mine && !state.myCinemas.size ? "Choose some cinemas first." : "Nothing matches these filters right now."}</p>`;
  $("#summary").textContent = out.length ? `${out.length} film${out.length === 1 ? "" : "s"} across ${shownVenues} cinema showing${shownVenues === 1 ? "" : "s"} in the next ${data.days_ahead} days` : "";
}

function filmCard(f, venues) {
  const poster = f.poster ? `<img class="poster" loading="lazy" src="${esc(f.poster)}" alt="">` : `<div class="poster"></div>`;
  const age = f.age_years != null ? `<span class="tag age">${Math.floor(f.age_years)} yr${Math.floor(f.age_years) === 1 ? "" : "s"}</span>` : `<span class="tag age">Re-release</span>`;
  const title = f.imdb ? `<a href="https://www.imdb.com/title/${esc(f.imdb)}/" target="_blank" rel="noopener">${esc(f.title)}</a>` : esc(f.title);
  const rows = venues.map(([cid, shows], i) => venueRow(cid, shows, i >= VISIBLE_VENUES)).join("");
  const more = venues.length > VISIBLE_VENUES ? `<button class="more" data-more>+ ${venues.length - VISIBLE_VENUES} more cinemas</button>` : "";
  return `<article class="film" id="${esc(f.key)}">
    ${poster}
    <div>
      <h3>${title}${f.year ? ` <span style="color:var(--muted)">(${f.year})</span>` : ""}</h3>
      <div class="meta">${age}${f.genres.map((g) => `<span class="tag">${esc(g)}</span>`).join("")}</div>
      <div class="venues">${rows}${more}</div>
    </div>
  </article>`;
}

function venueRow(cid, shows, hidden) {
  const c = cinemaById[cid];
  const times = shows.slice(0, VISIBLE_TIMES).map(([t, url]) => `<a href="${esc(url || c.url)}" target="_blank" rel="noopener">${fmtTime(t)}</a>`).join("");
  const extra = shows.length > VISIBLE_TIMES ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">+${shows.length - VISIBLE_TIMES}</a>` : "";
  return `<div class="venue"${hidden ? " hidden" : ""}>
    <div class="venue-name">${esc(chainName(c.chain))} · <b>${esc(c.name)}</b>${state.myCinemas.has(cid) ? " ★" : ""}</div>
    <div class="times">${times}${extra}</div>
  </div>`;
}

function focusFilm(key) {
  const el = document.getElementById(key);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  el.classList.add("flash");
}

// Cinema picker
function renderCinemaList() {
  const q = $("#cinema-search").value.trim().toLowerCase();
  const html = [];
  for (const chain of CHAIN_ORDER) {
    const list = cinemas.filter((c) => c.chain === chain && (!q || `${c.name} ${c.city}`.toLowerCase().includes(q)));
    if (!list.length) continue;
    html.push(`<h4>${esc(chainName(chain))}</h4>`);
    for (const c of list) {
      const city = c.city && !c.name.toLowerCase().includes(c.city.toLowerCase()) ? ` <small>${esc(c.city)}</small>` : "";
      html.push(`<label><input type="checkbox" value="${esc(c.id)}"${state.myCinemas.has(c.id) ? " checked" : ""}> ${esc(c.name)}${city}</label>`);
    }
  }
  $("#cinema-list").innerHTML = html.join("") || `<p class="empty">No cinemas match.</p>`;
}

function updatePickCount() {
  $("#pick-count").textContent = state.myCinemas.size ? `(${state.myCinemas.size})` : "";
}

$("#search").addEventListener("input", (e) => { state.q = e.target.value.trim().toLowerCase(); render(); });
$("#age").addEventListener("change", (e) => { state.age = Number(e.target.value); store.set("age", state.age); render(); });
$("#mine").addEventListener("change", (e) => { state.mine = e.target.checked; store.set("mine", state.mine); render(); });

document.addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (chip) {
    const set = chip.dataset.chain ? state.chains : state.genres;
    const val = chip.dataset.chain ?? chip.dataset.genre;
    set.has(val) ? set.delete(val) : set.add(val);
    chip.setAttribute("aria-pressed", set.has(val));
    render();
  }
  if (e.target.matches("[data-more]")) {
    e.target.parentElement.querySelectorAll(".venue[hidden]").forEach((v) => (v.hidden = false));
    e.target.remove();
  }
});

function openPicker() {
  $("#cinema-search").value = "";
  renderCinemaList();
  if (!$("#picker").open) $("#picker").showModal();
}
$("#pick").addEventListener("click", openPicker);
$("#cinema-search").addEventListener("input", renderCinemaList);
$("#cinema-list").addEventListener("change", (e) => {
  const id = e.target.value;
  e.target.checked ? state.myCinemas.add(id) : state.myCinemas.delete(id);
  store.set("cinemas", [...state.myCinemas]);
  updatePickCount();
  render();
});
$("#clear").addEventListener("click", () => {
  state.myCinemas.clear();
  store.set("cinemas", []);
  updatePickCount();
  renderCinemaList();
  render();
});

// Email alerts. Sign-ups go to a Google Apps Script (email/Code.gs), not to this site.
const ALERT_MODES = {
  subscribe: { title: "Email alerts", button: "Sign up", done: "Check your inbox and click the link to confirm. If it isn't there, look in spam." },
  confirm: { title: "Confirm alerts", text: "Get an email when a re-run is listed at your cinemas.", button: "Confirm", done: "You're signed up. Your first email will list what's on now." },
  unsubscribe: { title: "Unsubscribe", text: "Stop all CinAlerts emails to you?", button: "Unsubscribe", done: "You're unsubscribed." },
};
let alertRequest = {};

function openAlerts(action, token) {
  if (action === "subscribe" && !state.myCinemas.size) return openPicker();
  const n = state.myCinemas.size;
  const mode = ALERT_MODES[action];
  alertRequest = { action, token };
  $("#picker").close();
  $("#alerts-title").textContent = mode.title;
  $("#alerts-text").textContent = mode.text ?? `Get an email when a re-run is listed at the ${n === 1 ? "cinema" : `${n} cinemas`} you chose.`;
  $("#email").hidden = $("#email").disabled = action !== "subscribe";
  $("#alerts-privacy").hidden = action !== "subscribe";
  $("#alerts-message").textContent = "";
  $("#alerts-submit").textContent = mode.button;
  $("#alerts-submit").hidden = $("#alerts-submit").disabled = false;
  if (!$("#alerts").open) $("#alerts").showModal();
}

$("#alerts-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const request = { ...alertRequest };
  if (request.action === "subscribe") Object.assign(request, { email: $("#email").value.trim(), cinemas: [...state.myCinemas] });
  $("#alerts-submit").disabled = true;
  $("#alerts-message").textContent = "Sending…";
  let result;
  try {
    // A plain string body keeps this a "simple" request; Apps Script can't answer CORS preflights.
    result = await (await fetch(ALERTS_API, { method: "POST", body: JSON.stringify(request) })).json();
  } catch {
    result = { ok: false, error: "Couldn't reach the sign-up service. Please try again." };
  }
  $("#alerts-submit").disabled = false;
  $("#alerts-submit").hidden = result.ok;
  $("#alerts-message").textContent = result.ok ? ALERT_MODES[request.action].done : result.error;
});
$("[data-close]").addEventListener("click", () => $("#alerts").close());
document.querySelectorAll("[data-alerts]").forEach((b) => {
  b.hidden = !ALERTS_API;
  b.addEventListener("click", () => openAlerts("subscribe"));
});

// Links in emails look like #confirm=<token> and #unsubscribe=<token>; other hashes name a film.
function followHash() {
  const link = location.hash.match(/^#(confirm|unsubscribe)=([\w-]+)$/);
  if (!link) return focusFilm(decodeURIComponent(location.hash.slice(1)));
  history.replaceState(null, "", location.pathname);
  if (ALERTS_API) openAlerts(link[1], link[2]);
}
window.addEventListener("hashchange", followHash);

load().catch((err) => {
  $("#films").innerHTML = `<p class="empty">Couldn't load listings: ${esc(err.message)}</p>`;
});
