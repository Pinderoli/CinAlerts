// Runs email/Code.gs against small fakes of the Google services it uses.  node --test tests/alerts.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const DAY = 24 * 3600 * 1000;
const T0 = Date.parse("2026-12-01T17:00:00Z");
const ODEON = "odeon:1";

function world() {
  const w = { now: T0, mail: [], quota: 100, sheets: {}, files: {}, props: {}, failMail: false };
  class FakeDate extends Date {
    constructor(...a) { a.length ? super(...a) : super(w.now); }
    static now() { return w.now; }
  }
  const sheet = (rows) => ({
    getLastRow: () => rows.findLastIndex((r) => r.some((v) => v !== "")) + 1,
    getRange: (r, c, n, m) => {
      const range = {
        getValues: () => rows.slice(r - 1, r - 1 + n).map((x) => x.slice(0, m)),
        setNumberFormat: () => range,
        setValues: (v) => { v.forEach((x, i) => (rows[r - 1 + i] = [...x])); return range; },
        clearContent: () => { for (let i = 0; i < n; i++) rows[r - 1 + i] = Array(m).fill(""); },
      };
      return range;
    },
  });
  const book = {
    getSheetByName: (n) => w.sheets[n] && sheet(w.sheets[n]),
    insertSheet: (n) => sheet((w.sheets[n] = [])),
  };
  const ctx = {
    console: { error() {}, warn() {} },
    Date: FakeDate,
    SpreadsheetApp: { getActiveSpreadsheet: () => book },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { MimeType: {}, createTextOutput: (t) => ({ setMimeType: () => t }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => w.props[k] ?? null, setProperty: (k, v) => (w.props[k] = v) }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => "owner@example.com" }) },
    MailApp: {
      getRemainingDailyQuota: () => w.quota,
      sendEmail: (m) => { if (w.failMail) throw new Error("mail"); w.quota--; w.mail.push(m); },
    },
    UrlFetchApp: {
      fetch: (url) => {
        const f = w.files[url.match(/(\w+)\.json$/)[1]];
        return { getResponseCode: () => (f ? 200 : 404), getContentText: () => JSON.stringify(f) };
      },
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      formatDate: (d, tz, f) => (f.startsWith("EEE") ? d.toUTCString().slice(0, 11) : new Date(+d).toISOString().slice(0, 19)),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../email/Code.gs"), "utf8"), ctx);
  w.post = (body) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }));
  w.run = () => { w.mail = []; w.quota = 100; ctx.sendAlerts(); return w.mail.filter((m) => m.to !== "owner@example.com"); };
  w.list = (films, cid = ODEON) => {
    w.files.odeon = {
      chain: "odeon", name: "Odeon", generated: new Date(w.now).toISOString(), cinemas: [{ id: cid, name: "Leicester" }],
      films: films.map((t) => ({ key: t, title: t, year: 1979, showings: { [cid]: [["2099-01-01T18:30:00", "https://odeon.example/a"]] } })),
    };
  };
  w.token = (m, kind) => m.body.match(new RegExp(`#${kind}=(\\S+)`))[1];
  w.join = (email, cinemas = [ODEON]) => {
    assert.deepEqual(w.post({ action: "subscribe", email, cinemas }), { ok: true });
    assert.deepEqual(w.post({ action: "confirm", token: w.token(w.mail.at(-1), "confirm") }), { ok: true });
  };
  return w;
}

test("sign up, confirm, get each film once, unsubscribe", () => {
  const w = world();
  w.list(["Alien"]);
  assert.ok(w.post({ action: "subscribe", email: " A@Example.com ", cinemas: [ODEON] }).ok);
  const confirmToken = w.token(w.mail[0], "confirm");
  assert.equal(w.run().length, 0, "nothing before confirming");
  assert.ok(w.post({ action: "confirm", token: confirmToken }).ok);
  assert.ok(!w.post({ action: "confirm", token: confirmToken }).ok, "links work once");
  assert.ok(!w.post({ action: "confirm", token: "" }).ok);

  const [first] = w.run();
  assert.equal(first.to, "a@example.com");
  assert.equal(first.subject, "Back in cinemas: Alien (1979)");
  assert.match(first.body, /Odeon Leicester/);

  w.now += DAY; w.list(["Alien"]);
  assert.equal(w.run().length, 0, "no repeats");
  w.now += DAY; w.list(["Alien", "Heat"]);
  const [second] = w.run();
  assert.match(second.subject, /Heat/);
  assert.doesNotMatch(second.body, /Alien/);

  w.post({ action: "unsubscribe", token: "" });
  w.post({ action: "unsubscribe", token: "nope" });
  w.now += DAY; w.list(["Jaws"]);
  assert.equal(w.run().length, 1, "bad tokens unsubscribe nobody");
  assert.ok(w.post({ action: "unsubscribe", token: w.token(second, "unsubscribe") }).ok);
  assert.doesNotMatch(JSON.stringify(w.sheets.Subscribers), /a@example.com/);
  w.now += DAY; w.list(["Up"]);
  assert.equal(w.run().length, 0);
});

test("rejects bad input", () => {
  const w = world();
  for (const email of ["", "nope", "a@b", "=1+1@x.com", "a@b.com,c@d.com", "a@b.com\nBcc: c@d.com"]) {
    assert.ok(!w.post({ action: "subscribe", email, cinemas: [ODEON] }).ok, email);
  }
  assert.ok(!w.post({ action: "subscribe", email: "a@b.com", cinemas: [] }).ok);
  assert.ok(!w.post({ action: "subscribe", email: "a@b.com", cinemas: ["=evil"] }).ok);
  assert.ok(!w.post({ action: "nope" }).ok);
  assert.equal(w.mail.length, 0);
});

test("repeat sign-ups send one confirmation an hour, and there is a daily cap", () => {
  const w = world();
  w.post({ action: "subscribe", email: "a@b.com", cinemas: [ODEON] });
  w.post({ action: "subscribe", email: "a@b.com", cinemas: ["odeon:2"] });
  assert.equal(w.mail.length, 1);
  w.post({ action: "confirm", token: w.token(w.mail[0], "confirm") });
  assert.equal(w.sheets.Subscribers[1][1], "odeon:2");
  for (let i = 0; i < 60; i++) w.post({ action: "subscribe", email: `x${i}@b.com`, cinemas: [ODEON] });
  assert.equal(w.mail.length, 40);
});

test("someone else re-submitting an address changes nothing until confirmed", () => {
  const w = world();
  w.join("a@b.com");
  w.now += DAY;
  w.post({ action: "subscribe", email: "a@b.com", cinemas: ["odeon:9"] });
  w.list(["Alien"]);
  assert.equal(w.run().length, 1);
});

test("a failed confirmation email leaves no half-made sign-up", () => {
  const w = world();
  w.failMail = true;
  assert.ok(!w.post({ action: "subscribe", email: "a@b.com", cinemas: [ODEON] }).ok);
  w.failMail = false;
  assert.ok(w.post({ action: "subscribe", email: "a@b.com", cinemas: [ODEON] }).ok);
  assert.equal(w.mail.length, 1);
});

test("a chain outage doesn't re-send films, but a real return does", () => {
  const w = world();
  w.join("a@b.com");
  w.list(["Alien"]); assert.equal(w.run().length, 1);
  w.now += 40 * DAY; w.list(["Alien"]);
  assert.equal(w.run().length, 0, "not scanned for 40 days");
  for (let i = 0; i < 32; i++) { w.now += DAY; w.list([]); w.run(); }
  w.now += DAY; w.list(["Alien"]);
  assert.equal(w.run().length, 1, "gone for 32 days, then back");
});

test("the owner is warned once when a chain goes stale", () => {
  const w = world();
  w.list(["Alien"]); w.run();
  const warnings = () => { w.run(); return w.mail.filter((m) => m.to === "owner@example.com").length; };
  w.now += 2 * DAY; assert.equal(warnings(), 0);
  w.now += 2 * DAY; assert.equal(warnings(), 1);
  w.now += DAY; assert.equal(warnings(), 0);
});

test("when Gmail's limit runs out, the rest are sent next time", () => {
  const w = world();
  w.join("a@b.com"); w.join("c@d.com");
  w.list(["Alien"]);
  const got = [];
  const realRun = w.run;
  // First day: room for one email only.
  let q = 1;
  Object.defineProperty(w, "quota", { get: () => q, set: (v) => { if (v !== 100) q = v; }, configurable: true });
  got.push(...realRun().map((m) => m.to));
  assert.equal(got.length, 1);
  Object.defineProperty(w, "quota", { value: 100, writable: true, configurable: true });
  w.now += DAY; w.list(["Alien"]);
  got.push(...realRun().map((m) => m.to));
  assert.deepEqual(got.sort(), ["a@b.com", "c@d.com"]);
});

test("titles are escaped in HTML", () => {
  const w = world();
  w.join("a@b.com");
  w.list(["<img src=x>"]);
  assert.doesNotMatch(w.run()[0].htmlBody, /<img/);
});
