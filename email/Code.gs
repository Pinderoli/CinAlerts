/**
 * CinAlerts email alerts. Runs in a Google account as an Apps Script attached to a private Sheet.
 *
 * - The website posts sign-ups, confirmations and unsubscribes to doPost().
 * - sendAlerts() runs daily, reads the listings the website shows, and emails each confirmed
 *   subscriber about re-runs that are new at their cinemas.
 *
 * Setup: see README.md. Run setup() once, then deploy as a web app.
 */

const SITE = "https://pinderoli.github.io/CinAlerts";
const CHAINS = ["odeon", "cineworld", "vue", "picturehouse", "everyman", "curzon"];
const DAY = 24 * 3600 * 1000;
const SEND_HOUR = 17; // UK time. Late enough for both the home scan and GitHub's to have run.
const REALERT_DAYS = 30; // alert again if a film was gone from a cinema for this long
const STALE_DAYS = 3; // email the owner when a chain hasn't updated for this long
const MAX_CINEMAS = 100;
const MAX_CONFIRMATIONS_PER_DAY = 40; // keeps most of Gmail's daily limit for alerts
const RESEND_AFTER = 3600 * 1000;
const PENDING_DAYS = 7;

const TABLES = {
  Subscribers: ["email", "cinemas", "pending", "confirm_token", "manage_token", "requested_at", "last_sent"],
  Seen: ["pair", "appeared", "last_seen"],
  Chains: ["chain", "generated", "warned"],
};

/** Run once by hand: creates the sheets and the daily timer. Safe to run again. */
function setup() {
  Object.keys(TABLES).forEach((name) => writeTable(name, readTable(name)));
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === "sendAlerts")
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("sendAlerts").timeBased().everyDays(1).atHour(SEND_HOUR).inTimezone("Europe/London").create();
}

// --- Requests from the website ---

function doPost(e) {
  let result;
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    const body = JSON.parse(e.postData.contents);
    if (body.action === "subscribe") result = subscribe(body);
    else if (body.action === "confirm") result = confirm(body);
    else if (body.action === "unsubscribe") result = unsubscribe(body);
    else result = { ok: false, error: "Unknown request." };
  } catch (err) {
    console.error(err);
    result = { ok: false, error: "Something went wrong. Please try again." };
  } finally {
    lock.releaseLock();
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function subscribe(body) {
  const email = String(body.email || "").trim().toLowerCase();
  if (email.length > 254 || !/^[a-z0-9][a-z0-9._%+'-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email)) {
    return { ok: false, error: "That email address doesn't look right." };
  }
  const cinemas = Array.isArray(body.cinemas) ? [...new Set(body.cinemas.map(String))] : [];
  const valid = new RegExp(`^(${CHAINS.join("|")}):[A-Za-z0-9_-]{1,40}$`);
  if (!cinemas.length) return { ok: false, error: "Choose at least one cinema first." };
  if (cinemas.length > MAX_CINEMAS) return { ok: false, error: `Choose ${MAX_CINEMAS} cinemas or fewer.` };
  if (!cinemas.every((c) => valid.test(c))) return { ok: false, error: "Unknown cinema. Reload the page and try again." };

  const now = Date.now();
  const rows = readTable("Subscribers");
  let row = rows.find((r) => r.email === email);
  // Within an hour of the last confirmation email, just update what its link will confirm.
  if (row && row.confirm_token && now - Number(row.requested_at) < RESEND_AFTER) {
    row.pending = cinemas.join(" ");
    writeTable("Subscribers", rows);
    return { ok: true };
  }
  if (!takeConfirmationSlot()) return { ok: false, error: "Too many sign-ups today. Please try again tomorrow." };

  if (!row) {
    row = { email, cinemas: "", manage_token: Utilities.getUuid(), last_sent: "0" };
    rows.push(row);
  }
  row.pending = cinemas.join(" ");
  row.confirm_token = Utilities.getUuid();
  row.requested_at = String(now);
  const link = `${SITE}/#confirm=${row.confirm_token}`;
  // Email first: if this throws, nothing is saved and the visitor can simply try again.
  MailApp.sendEmail({
    to: email,
    name: "CinAlerts",
    subject: "Confirm your CinAlerts emails",
    body: `Confirm that you want emails about re-runs at the cinemas you chose:\n${link}\n\nIf you didn't ask for this, ignore this email.`,
    htmlBody: `<p>Confirm that you want emails about re-runs at the cinemas you chose:</p><p><a href="${link}">Confirm my alerts</a></p><p>If you didn't ask for this, ignore this email.</p>`,
  });
  writeTable("Subscribers", rows);
  return { ok: true };
}

function confirm(body) {
  const rows = readTable("Subscribers");
  const row = body.token && rows.find((r) => r.confirm_token === body.token);
  if (!row) return { ok: false, error: "This link has expired or was already used." };
  row.cinemas = row.pending;
  row.pending = "";
  row.confirm_token = "";
  row.last_sent = "0"; // so the next email lists everything currently on at the new choice of cinemas
  writeTable("Subscribers", rows);
  return { ok: true };
}

function unsubscribe(body) {
  const rows = readTable("Subscribers");
  const rest = rows.filter((r) => !body.token || r.manage_token !== body.token);
  if (rest.length < rows.length) writeTable("Subscribers", rest);
  return { ok: true }; // also for unknown tokens: they are already unsubscribed
}

function takeConfirmationSlot() {
  const props = PropertiesService.getScriptProperties();
  const today = ukTime().slice(0, 10);
  const [day, count] = (props.getProperty("confirmations") || "").split("=");
  const used = day === today ? Number(count) : 0;
  if (used >= MAX_CONFIRMATIONS_PER_DAY || MailApp.getRemainingDailyQuota() < 1) return false;
  props.setProperty("confirmations", `${today}=${used + 1}`);
  return true;
}

// --- Daily alerts ---

function sendAlerts() {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const now = Date.now();
    const files = CHAINS.map(fetchChain).filter(Boolean);
    const appeared = recordListings(files, now);

    const rows = readTable("Subscribers").filter((r) => r.cinemas || now - Number(r.requested_at) < PENDING_DAYS * DAY);
    writeTable("Subscribers", rows);
    // Longest-waiting first, so that hitting Gmail's daily limit doesn't always skip the same people.
    const queue = rows.filter((r) => r.cinemas).sort((a, b) => Number(a.last_sent) - Number(b.last_sent));
    for (const sub of queue) {
      const films = newFilms(sub, files, appeared);
      if (!films.length) continue;
      if (MailApp.getRemainingDailyQuota() < 1) {
        console.warn("Gmail's daily limit is used up; the rest will be sent tomorrow.");
        break;
      }
      try {
        MailApp.sendEmail(digest(sub, films));
      } catch (err) {
        console.error(`An alert couldn't be sent: ${err}`);
        continue;
      }
      sub.last_sent = String(now);
      writeTable("Subscribers", rows); // after each email, so a crash can't cause repeats
    }
  } finally {
    lock.releaseLock();
  }
}

function fetchChain(chain) {
  try {
    const r = UrlFetchApp.fetch(`${SITE}/data/chains/${chain}.json`, { muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) throw new Error(`HTTP ${r.getResponseCode()}`);
    return JSON.parse(r.getContentText("UTF-8"));
  } catch (err) {
    console.error(`Couldn't load ${chain}: ${err}`);
    return null;
  }
}

/** Updates the Seen and Chains sheets. Returns {film|cinema: time it (re)appeared}. */
function recordListings(files, now) {
  const seen = new Map(readTable("Seen").map((r) => [r.pair, r]));
  const chains = new Map(readTable("Chains").map((r) => [r.chain, r]));
  const stale = [];
  for (const f of files) {
    const generated = Date.parse(f.generated);
    const state = chains.get(f.chain) || { chain: f.chain, generated: "0", warned: "" };
    const previous = Number(state.generated);
    if (generated > previous) {
      for (const film of f.films) {
        for (const cid of Object.keys(film.showings)) {
          const pair = `${film.key}|${cid}`;
          const old = seen.get(pair);
          // Compare with the previous scan rather than today: a chain that couldn't be scanned
          // for a month hasn't dropped its films.
          const returned = old && previous - Number(old.last_seen) >= REALERT_DAYS * DAY;
          seen.set(pair, { pair, appeared: !old || returned ? String(now) : old.appeared, last_seen: String(generated) });
        }
      }
      state.generated = String(generated);
      state.warned = "";
    }
    if (now - generated > STALE_DAYS * DAY && !state.warned) {
      stale.push(f.name);
      state.warned = "yes";
    }
    chains.set(f.chain, state);
  }
  const keep = [...seen.values()].filter((r) => now - Number(r.last_seen) < 180 * DAY);
  writeTable("Seen", keep);
  writeTable("Chains", [...chains.values()]);
  if (stale.length && MailApp.getRemainingDailyQuota() > 0) {
    MailApp.sendEmail({
      to: Session.getEffectiveUser().getEmail(),
      subject: `CinAlerts: no recent listings for ${stale.join(", ")}`,
      body: `These chains haven't updated for over ${STALE_DAYS} days: ${stale.join(", ")}.\n\nCheck that the scanner at home is running.\n${SITE}`,
    });
  }
  return new Map(keep.map((r) => [r.pair, Number(r.appeared)]));
}

/** Films that appeared at the subscriber's cinemas since their last email and still have showings to come. */
function newFilms(sub, files, appeared) {
  const mine = new Set(sub.cinemas.split(" "));
  const since = Number(sub.last_sent);
  const nowLocal = ukTime();
  const films = new Map();
  for (const f of files) {
    const cinemas = new Map(f.cinemas.map((c) => [c.id, c]));
    for (const film of f.films) {
      for (const [cid, shows] of Object.entries(film.showings)) {
        if (!mine.has(cid) || !((appeared.get(`${film.key}|${cid}`) || 0) > since)) continue;
        const upcoming = shows.filter(([start]) => start >= nowLocal);
        if (!upcoming.length) continue;
        if (!films.has(film.key)) films.set(film.key, { film, venues: [] });
        films.get(film.key).venues.push({ name: `${f.name} ${(cinemas.get(cid) || {}).name || ""}`.trim(), shows: upcoming });
      }
    }
  }
  const first = (x) => x.venues.map((v) => v.shows[0][0]).sort()[0];
  return [...films.values()].sort((a, b) => (first(a) < first(b) ? -1 : 1));
}

function digest(sub, films) {
  const label = ({ film }) => (film.year ? `${film.title} (${film.year})` : film.title);
  const unsubscribeUrl = `${SITE}/#unsubscribe=${sub.manage_token}`;
  const times = (shows) => shows.slice(0, 6).map(([start]) => formatStart(start)).join(", ") + (shows.length > 6 ? ` +${shows.length - 6} more` : "");
  const text = films.map((x) => `${label(x)}\n${x.venues.map((v) => `  ${v.name}: ${times(v.shows)}`).join("\n")}`);
  const html = films.map((x) => {
    const venues = x.venues.map((v) => {
      const url = /^https?:\/\//.test(v.shows[0][1] || "") ? v.shows[0][1] : SITE;
      return `<li><a href="${esc(url)}">${esc(v.name)}</a>: ${esc(times(v.shows))}</li>`;
    });
    return `<h3 style="margin:20px 0 4px"><a href="${SITE}/#${encodeURIComponent(x.film.key)}">${esc(label(x))}</a></h3><ul style="margin:0;padding-left:20px">${venues.join("")}</ul>`;
  });
  return {
    to: sub.email,
    name: "CinAlerts",
    subject: films.length === 1 ? `Back in cinemas: ${label(films[0])}` : `${films.length} re-runs at your cinemas`,
    body: `${text.join("\n\n")}\n\nChange cinemas: ${SITE}\nUnsubscribe: ${unsubscribeUrl}`,
    htmlBody: `${html.join("")}<p style="margin-top:28px;color:#777;font-size:12px"><a href="${SITE}">Change cinemas</a> · <a href="${unsubscribeUrl}">Unsubscribe</a></p>`,
  };
}

// --- Helpers ---

function ukTime() {
  return Utilities.formatDate(new Date(), "Europe/London", "yyyy-MM-dd'T'HH:mm:ss");
}

/** "2026-12-27T18:30:00" (UK local time) -> "Sun 27 Dec 18:30" */
function formatStart(start) {
  const d = new Date(`${start.slice(0, 10)}T12:00:00Z`);
  return `${Utilities.formatDate(d, "UTC", "EEE d MMM")} ${start.slice(11, 16)}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function readTable(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const cols = TABLES[name];
  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, cols.length)
    .getValues()
    .filter((r) => r[0] !== "")
    .map((r) => Object.fromEntries(cols.map((c, i) => [c, String(r[i])])));
}

function writeTable(name, rows) {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = book.getSheetByName(name) || book.insertSheet(name);
  const cols = TABLES[name];
  const values = [cols, ...rows.map((r) => cols.map((c) => r[c] || ""))];
  const before = sheet.getLastRow();
  // Plain text format stops Sheets turning values into dates or numbers.
  sheet.getRange(1, 1, values.length, cols.length).setNumberFormat("@").setValues(values);
  if (before > values.length) sheet.getRange(values.length + 1, 1, before - values.length, cols.length).clearContent();
}
