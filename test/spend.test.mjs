// Tests for spend estimates, the ledger and check-ins. Run with `npm test`.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const spend = require("../dist/spend.js");
const paths = require("../dist/paths.js");

const SEEDREAM = "bytedance/seedream/v5.5/text-to-image";
const SEEDANCE = "bytedance/seedance-2.5/flash/image-to-video";
const PRICES = {
  [SEEDREAM]: { unit_price: 0.03, unit: "units", currency: "USD" },
  [SEEDANCE]: { unit_price: 0.014, unit: "1000 tokens", currency: "USD" },
  "test/nine-dollar": { unit_price: 9, unit: "image", currency: "USD" },
  "test/per-second": { unit_price: 0.1, unit: "second", currency: "USD" },
  "test/megapixel": { unit_price: 0.025, unit: "megapixel", currency: "USD" },
  "test/weird": { unit_price: 1, unit: "gpu-fortnight", currency: "USD" },
  "test/euro": { unit_price: 1, unit: "image", currency: "EUR" },
};
const lookup = async (id) =>
  PRICES[id] ? { price: PRICES[id] } : { price: null, reason: "fal returned no price for this model" };

let tmp;
let counter = 0;
let ledger;
let env;
let clock;

before(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fal-spend-")));
});
after(async () => {
  paths.disablePathRestrictions();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  paths.disablePathRestrictions();
  ledger = path.join(tmp, `ledger-${++counter}.jsonl`);
  env = { FAL_SPEND_LEDGER: ledger };
  clock = new Date(2026, 11, 5, 10, 0, 0); // 5 December 2026, local time
});

const tracker = (extra = {}) =>
  new spend.SpendTracker({ env: { ...env, ...extra }, priceLookup: lookup, now: () => clock, log: () => {} });

const seed = (usd, month = "2026-12") =>
  fs.appendFile(
    ledger,
    JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", month, kind: "run", model: "seed", usd, confidence: "exact", basis: "seed" }) + "\n"
  );

const codeFrom = (message) => message.match(/spend_confirmation set to "([0-9A-F]+)"/)[1];

// ── crossesLine / nextLine ──

test("small spend under the line does not cross", () => {
  assert.equal(spend.crossesLine(0, 0.03, 5), false);
  assert.equal(spend.crossesLine(4.96, 0.03, 5), false);
  assert.equal(spend.crossesLine(5.02, 0.03, 5), false);
});

test("reaching the line exactly counts as crossing", () => {
  assert.equal(spend.crossesLine(4.97, 0.03, 5), true);
});

test("a request larger than the step always crosses", () => {
  assert.equal(spend.crossesLine(0, 9, 5), true);
  assert.equal(spend.crossesLine(17.32, 9, 5), true);
});

test("accumulated three-cent charges cross at the right moment", () => {
  let total = 0;
  let asked = 0;
  for (let i = 0; i < 200; i++) {
    if (spend.crossesLine(total, 0.03, 5)) asked++;
    total = Math.round((total + 0.03) * 1e6) / 1e6;
  }
  assert.equal(asked, 1); // 200 x $0.03 = $6.00: only the $5 line
});

test("a step of zero turns check-ins off", () => {
  assert.equal(spend.crossesLine(4.99, 100, 0), false);
  assert.equal(spend.nextLine(4.99, 0), null);
});

test("nextLine gives the next multiple above the total", () => {
  assert.equal(spend.nextLine(0, 5), 5);
  assert.equal(spend.nextLine(26.32, 5), 30);
  assert.equal(spend.nextLine(5, 5), 10);
});

// ── Estimates ──

test("image models: unit price times number of images", () => {
  const one = spend.estimateFromPrice(PRICES[SEEDREAM], SEEDREAM, { prompt: "x" });
  assert.equal(one.usd, 0.03);
  const four = spend.estimateFromPrice(PRICES[SEEDREAM], SEEDREAM, { num_images: 4 });
  assert.equal(four.usd, 0.12);
  const exact = spend.estimateFromPrice(PRICES["test/nine-dollar"], "test/nine-dollar", {});
  assert.equal(exact.confidence, "exact");
});

test("token-priced video is within 2% of fal's own quote", () => {
  // fal quoted $1.531726 for 5 seconds at 720p on Seedance 2.5 Flash.
  const e = spend.estimateFromPrice(PRICES[SEEDANCE], SEEDANCE, { duration: "5", resolution: "720p" });
  assert.ok(Math.abs(e.usd - 1.531726) / 1.531726 < 0.02, `got ${e.usd}`);
  const eight = spend.estimateFromPrice(PRICES[SEEDANCE], SEEDANCE, { duration: "8" });
  assert.ok(eight.usd > 2.3 && eight.usd < 2.6, `got ${eight.usd}`);
});

test("video with duration auto cannot be estimated", () => {
  const e = spend.estimateFromPrice(PRICES[SEEDANCE], SEEDANCE, { duration: "auto" });
  assert.equal(e.usd, null);
  assert.equal(e.confidence, "unknown");
});

test("per-second and per-megapixel units", () => {
  assert.equal(spend.estimateFromPrice(PRICES["test/per-second"], "x", { duration: 6 }).usd, 0.6);
  const mp = spend.estimateFromPrice(PRICES["test/megapixel"], "x", {
    image_size: { width: 1024, height: 1536 },
    num_images: 2,
  });
  assert.equal(mp.usd, 0.1); // 2 images x 2 MP (rounded up) x $0.025
});

test("no price, an unknown unit or a non-USD price is unknown", () => {
  assert.equal(spend.estimateFromPrice(null, "x", {}).usd, null);
  assert.equal(spend.estimateFromPrice(PRICES["test/weird"], "x", {}).usd, null);
  assert.equal(spend.estimateFromPrice(PRICES["test/euro"], "x", {}).usd, null);
});

test("Seedream edit adds the reference-image fee, matching fal's own quotes", async () => {
  const EDIT = "bytedance/seedream/v5.5/edit";
  const t = new spend.SpendTracker({
    env,
    now: () => clock,
    log: () => {},
    priceLookup: async () => ({ price: { unit_price: 0.03, unit: "units", currency: "USD" } }),
  });
  const refs = (n) => Array.from({ length: n }, (_, i) => `https://example.com/ref${i}.png`);
  // Figures from fal's request estimator on 2026-12-05.
  assert.equal((await t.estimate(EDIT, { image_urls: refs(1) })).usd, 0.042);
  assert.equal((await t.estimate(EDIT, { image_urls: refs(3) })).usd, 0.066);
  assert.equal((await t.estimate(EDIT, { image_urls: refs(3), num_images: 2 })).usd, 0.132);
  assert.equal((await t.estimate(EDIT, { image_urls: refs(2) })).usd, 0.054);
  assert.match((await t.estimate(EDIT, { image_urls: refs(2) })).basis, /2 reference image\(s\) x \$0\.012/);

  // No fee where none is known: text-to-image, and other models' edit endpoints.
  assert.equal((await t.estimate(SEEDREAM, { prompt: "x" })).usd, 0.03);
  assert.equal((await t.estimate("some/other/edit", { image_urls: refs(4) })).usd, 0.03);
});

test("referenceImageCount counts attached images", () => {
  assert.equal(spend.referenceImageCount({}), 0);
  assert.equal(spend.referenceImageCount({ image_urls: ["a", "b", ""] }), 2);
  assert.equal(spend.referenceImageCount({ image_url: "a" }), 1);
});

test("a reference fee can be what tips a request over the check-in line", async () => {
  await seed(4.95);
  const t = new spend.SpendTracker({
    env,
    now: () => clock,
    log: () => {},
    priceLookup: async () => ({ price: { unit_price: 0.03, unit: "units", currency: "USD" } }),
  });
  // $4.95 + $0.03 stays under $5; $4.95 + $0.054 does not.
  assert.equal((await t.preflight("run", SEEDREAM, { prompt: "x" })).ok, true);
  const held = await t.preflight("run", "bytedance/seedream/v5.5/edit", {
    prompt: "x",
    image_urls: ["https://example.com/a.png", "https://example.com/b.png"],
  });
  assert.equal(held.ok, false);
  assert.ok(held.message.includes("After this $0.05 generation you will have spent $5.00 this month."), held.message);
});

// ── Check-ins ──

test("a cheap request under the line runs without asking", async () => {
  const t = tracker();
  const gate = await t.preflight("run", SEEDREAM, { prompt: "a" });
  assert.equal(gate.ok, true);
  assert.equal(gate.estimate.usd, 0.03);
});

test("a request that crosses the line is held, with the agreed wording", async () => {
  await seed(17.32);
  const t = tracker();
  const gate = await t.preflight("run", "test/nine-dollar", { prompt: "a" });
  assert.equal(gate.ok, false);
  assert.match(gate.message, /Nothing was submitted and nothing was charged/);
  assert.ok(
    gate.message.includes(
      "After this $9.00 generation you will have spent $26.32 this month. Do you want to proceed?"
    ),
    gate.message
  );
});

test("the confirmation code lets that exact request through, once", async () => {
  await seed(4.99);
  const t = tracker();
  const input = { prompt: "portrait", num_images: 1 };
  const held = await t.preflight("run", SEEDREAM, input);
  assert.equal(held.ok, false);
  const code = codeFrom(held.message);

  // Same request, key order changed: still the same request.
  const ok = await t.preflight("run", SEEDREAM, { num_images: 1, prompt: "portrait" }, code);
  assert.equal(ok.ok, true);

  // The code cannot be used a second time.
  const again = await t.preflight("run", SEEDREAM, input, code);
  assert.equal(again.ok, false);
  assert.match(again.message, /does not match this request or has expired/);
});

test("a code issued for one request does not approve a different one", async () => {
  await seed(4.99);
  const t = tracker();
  const held = await t.preflight("run", SEEDREAM, { prompt: "portrait" });
  const code = codeFrom(held.message);
  const other = await t.preflight("run", SEEDREAM, { prompt: "portrait", num_images: 6 }, code);
  assert.equal(other.ok, false);
  const otherModel = await t.preflight("run", "test/nine-dollar", { prompt: "portrait" }, code);
  assert.equal(otherModel.ok, false);
});

test("a confirmation code expires after 15 minutes", async () => {
  await seed(4.99);
  const t = tracker();
  const held = await t.preflight("run", SEEDREAM, { prompt: "a" });
  const code = codeFrom(held.message);
  clock = new Date(clock.getTime() + 16 * 60 * 1000);
  const late = await t.preflight("run", SEEDREAM, { prompt: "a" }, code);
  assert.equal(late.ok, false);
});

test("a request with no price estimate always asks first", async () => {
  const t = tracker();
  const gate = await t.preflight("run", "test/unlisted", { prompt: "a" });
  assert.equal(gate.ok, false);
  assert.match(gate.message, /cannot be estimated \(fal returned no price for this model\)/);
  assert.match(gate.message, /You have spent \$0\.00 this month/);
});

test("check-ins can be turned off", async () => {
  await seed(4.99);
  const t = tracker({ FAL_SPEND_CHECKIN_USD: "0" });
  assert.equal((await t.preflight("run", "test/nine-dollar", {})).ok, true);
});

test("the check-in step is configurable", async () => {
  await seed(6);
  const t = tracker({ FAL_SPEND_CHECKIN_USD: "10" });
  assert.equal((await t.preflight("run", SEEDREAM, {})).ok, true); // $6.03 is under $10
  assert.equal((await t.preflight("run", "test/nine-dollar", {})).ok, false); // $15 crosses $10
});

// ── Ledger ──

test("recorded spend adds up and feeds the next check", async () => {
  const t = tracker();
  for (let i = 0; i < 3; i++) {
    const gate = await t.preflight("run", SEEDREAM, { prompt: String(i) });
    await t.record("run", SEEDREAM, gate.estimate, `req-${i}`);
  }
  assert.equal(await t.currentMonthTotal(), 0.09);
});

test("a new month starts from zero and keeps the old month's total", async () => {
  await seed(12.5, "2026-11");
  await seed(1.25, "2026-12");
  const t = tracker();
  assert.equal(await t.currentMonthTotal(), 1.25);
  clock = new Date(2027, 0, 1, 0, 5, 0);
  assert.equal(await t.currentMonthTotal(), 0);
  const summary = await t.summary();
  assert.match(summary, /2026-11\s+\$12\.50/);
  assert.match(summary, /2026-12\s+\$1\.25/);
});

test("cancelling a submitted job reverses its ledger entry, once", async () => {
  const t = tracker();
  const gate = await t.preflight("submit", SEEDANCE, { duration: "5" });
  await t.record("submit", SEEDANCE, gate.estimate, "job-1");
  assert.ok((await t.currentMonthTotal()) > 1.4);
  assert.equal(await t.voidRequest("job-1"), true);
  assert.equal(await t.currentMonthTotal(), 0);
  assert.equal(await t.voidRequest("job-1"), false);
  assert.equal(await t.voidRequest("never-submitted"), false);
});

test("a damaged ledger line is skipped, not fatal", async () => {
  await seed(1);
  await fs.appendFile(ledger, "this is not json\n");
  await seed(2);
  assert.equal(await tracker().currentMonthTotal(), 3);
});

test("a missing ledger file means nothing spent", async () => {
  assert.equal(await tracker().currentMonthTotal(), 0);
});

// ── Report ──

test("the Markdown report shows this month and the history", async () => {
  await seed(12.5, "2026-11");
  const report = path.join(tmp, `report-${counter}.md`);
  const t = tracker({ FAL_SPEND_REPORT: report });
  const gate = await t.preflight("run", SEEDREAM, { prompt: "a" });
  await t.record("run", SEEDREAM, gate.estimate, "r1");
  const text = await fs.readFile(report, "utf8");
  assert.match(text, /^# fal\.ai Spend/);
  assert.match(text, /## This Month \(2026-12\)/);
  assert.match(text, /Estimated spend: \$0\.03/);
  assert.match(text, /Next check-in at: \$5\.00/);
  assert.match(text, /Paid requests: 1/);
  assert.match(text, /\| Month \| Paid requests \| Estimated spend \|/);
  assert.match(text, /\| 2026-11 \| 1 \| \$12\.50 \|/);
  assert.match(text, /\| 2026-12 \| 1 \| \$0\.03 \|/);
});

test("the report is written where configured, even outside the allowed folders", async () => {
  paths.enablePathRestrictions();
  const allowed = path.join(tmp, "allowed-out");
  const metrics = path.join(tmp, `metrics-${counter}`);
  await fs.mkdir(allowed, { recursive: true });
  await fs.mkdir(metrics);
  const report = path.join(metrics, "fal Spend.md");
  const cfg = { FAL_SPEND_REPORT: report, FAL_OUTPUT_DIR: allowed };
  const t = tracker(cfg);

  const status = await t.writeReport();
  assert.deepEqual(status, { configured: true, path: report });
  assert.match(await fs.readFile(report, "utf8"), /^# fal\.ai Spend/);

  // Naming a report file does not open its folder to tool calls.
  await assert.rejects(
    paths.assertPathAllowed(report, "read", { ...env, ...cfg }),
    { name: "PathNotAllowedError" }
  );
  await assert.rejects(
    paths.assertPathAllowed(path.join(metrics, "other.md"), "write", { ...env, ...cfg }),
    { name: "PathNotAllowedError" }
  );
});

test("a report that cannot be written is reported, with the reason", async () => {
  const relative = await tracker({ FAL_SPEND_REPORT: "reports/spend.md" }).writeReport();
  assert.equal(relative.configured, true);
  assert.match(relative.error, /must be an absolute path/);

  // A path that is a directory cannot be written as a file.
  const dir = path.join(tmp, `is-a-dir-${counter}`);
  await fs.mkdir(dir);
  const t = tracker({ FAL_SPEND_REPORT: dir });
  const status = await t.writeReport();
  assert.ok(status.error, "expected an error");
  assert.match(await t.summary(), /Report file: NOT written to .*is-a-dir/);
});

test("a mistyped report folder is an error, not a new directory", async () => {
  const typo = path.join(tmp, `Robot\\ Assistant-${counter}`, "Metrics", "report.md");
  const t = tracker({ FAL_SPEND_REPORT: typo });
  const status = await t.writeReport();
  assert.equal(status.configured, true);
  assert.match(status.error, /folder does not exist/);
  await assert.rejects(fs.stat(path.dirname(path.dirname(typo))), { code: "ENOENT" });
  assert.match(await t.summary(), /Report file: NOT written to .*folder does not exist/);
});

test("report rows use local time, like the month boundaries", async () => {
  const when = new Date(2026, 11, 5, 11, 18, 0); // 11:18 local, whatever the zone
  await fs.appendFile(
    ledger,
    JSON.stringify({ ts: when.toISOString(), month: "2026-12", kind: "run", model: "m/x", usd: 0.03, confidence: "exact", basis: "test" }) + "\n"
  );
  const text = spend.renderReport(await spend.readLedger(ledger), clock, 5);
  assert.match(text, /\| When \| Model \| Estimate \| Basis \|/);
  assert.match(text, /\| 2026-12-05 11:18 \| `m\/x` \| \$0\.03 \|/);
  assert.match(text, /Last updated: 2026-12-05 10:00/);
  assert.equal(spend.localStamp(when), "2026-12-05 11:18");
});

test("the summary says where the report is, or that none is configured", async () => {
  assert.match(await tracker().summary(), /Report file: not configured/);
  const report = path.join(tmp, `summary-report-${counter}.md`);
  const text = await tracker({ FAL_SPEND_REPORT: report }).summary();
  assert.ok(text.includes(`Report file: ${report} (updated just now).`), text);
  assert.ok(text.includes(`Ledger file: ${ledger}`), text);
  // Calling the summary wrote the report.
  assert.match(await fs.readFile(report, "utf8"), /## Monthly Totals/);
});

// ── Price lookup ──

test("price lookup parses fal's response, caches hits and not misses", async () => {
  let calls = 0;
  const fakeFetch = async (url) => {
    calls++;
    if (String(url).includes(encodeURIComponent(SEEDREAM))) {
      return { ok: true, json: async () => ({ prices: [{ endpoint_id: SEEDREAM, ...PRICES[SEEDREAM] }] }) };
    }
    return { ok: false, json: async () => ({}) };
  };
  const look = spend.createPriceLookup({ FAL_KEY: "k" }, fakeFetch);
  assert.deepEqual((await look(SEEDREAM)).price, PRICES[SEEDREAM]);
  assert.deepEqual((await look(SEEDREAM)).price, PRICES[SEEDREAM]);
  assert.equal(calls, 1);
  assert.equal((await look("nope/model")).price, null);
  assert.equal((await look("nope/model")).price, null);
  assert.equal(calls, 3);
});

test("a failed price lookup says why", async () => {
  const unauthorized = spend.createPriceLookup({ FAL_KEY: "bad" }, async () => ({
    ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}),
  }));
  assert.equal((await unauthorized(SEEDREAM)).reason, "price lookup failed: 401 Unauthorized");

  const offline = spend.createPriceLookup({ FAL_KEY: "k" }, async () => {
    throw new Error("fetch failed");
  });
  assert.equal((await offline(SEEDREAM)).reason, "price lookup failed: fetch failed");

  const noKey = spend.createPriceLookup({}, async () => {
    throw new Error("should not be called without a key");
  });
  assert.match((await noKey(SEEDREAM)).reason, /no fal API key is set/);

  const unlisted = spend.createPriceLookup({ FAL_KEY: "k" }, async () => ({
    ok: true, json: async () => ({ prices: [] }),
  }));
  assert.equal((await unlisted(SEEDREAM)).reason, "fal returned no price for this model");
});

test("the reason reaches the check-in question", async () => {
  const t = new spend.SpendTracker({
    env,
    now: () => clock,
    log: () => {},
    priceLookup: spend.createPriceLookup({ FAL_KEY: "bad" }, async () => ({
      ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}),
    })),
  });
  const gate = await t.preflight("run", SEEDREAM, { prompt: "a" });
  assert.equal(gate.ok, false);
  assert.match(gate.message, /cannot be estimated \(price lookup failed: 401 Unauthorized\)/);
});

test("the summary counts paid requests, with the singular for one", async () => {
  const t = tracker();
  const gate = await t.preflight("run", SEEDREAM, { prompt: "a" });
  await t.record("run", SEEDREAM, gate.estimate);
  assert.match(await t.summary(), /\(1 paid request\)/);
  await t.record("run", SEEDREAM, gate.estimate);
  assert.match(await t.summary(), /\(2 paid requests\)/);
});
