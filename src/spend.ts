import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

// ── Spend tracking and check-ins ──
//
// The MCP server estimates the cost of every paid call before it runs, keeps a
// ledger of what has been spent, and pauses for a check-in whenever a request
// would take the month's total to or past the next multiple of the check-in
// step ($5 by default). There is no hard cap: the check-in is a question for
// the user, relayed by the assistant.
//
// All amounts are ESTIMATES from fal's list prices. They are not invoices.

// ── Prices ──

export interface PriceInfo {
  unit_price: number;
  unit: string;
  currency: string;
}

/** A price, or the reason one could not be found. */
export interface PriceResult {
  price: PriceInfo | null;
  reason?: string;
}

export type PriceLookup = (modelId: string) => Promise<PriceResult>;

const PRICE_TTL_MS = 5 * 60 * 1000;

export function createPriceLookup(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): PriceLookup {
  const cache = new Map<string, { at: number; price: PriceInfo }>();
  const base = (env.FAL_PLATFORM_API_URL || "https://api.fal.ai").replace(/\/+$/, "");

  return async (modelId: string) => {
    const hit = cache.get(modelId);
    if (hit && Date.now() - hit.at < PRICE_TTL_MS) return { price: hit.price };

    const key = env.FAL_KEY || env.FAL_AI_API_KEY;
    if (!key) {
      return { price: null, reason: "no fal API key is set (FAL_KEY), so prices cannot be looked up" };
    }

    // Failures are never cached: a missing price forces a check-in, and the
    // cause (a bad key, a network blip) may be fixed by the next call.
    try {
      const url = `${base}/v1/models/pricing?endpoint_id=${encodeURIComponent(modelId)}`;
      const res = await fetchImpl(url, { headers: { Authorization: `Key ${key}` } });
      if (!res.ok) {
        const status = [res.status, res.statusText].filter(Boolean).join(" ");
        return { price: null, reason: `price lookup failed: ${status || "HTTP error"}` };
      }
      const data: any = await res.json();
      const row = (data?.prices || []).find((p: any) => p?.endpoint_id === modelId);
      if (!row || typeof row.unit_price !== "number" || typeof row.unit !== "string") {
        return { price: null, reason: "fal returned no price for this model" };
      }
      const price: PriceInfo = {
        unit_price: row.unit_price,
        unit: row.unit,
        currency: row.currency || "USD",
      };
      cache.set(modelId, { at: Date.now(), price });
      return { price };
    } catch (err: any) {
      return { price: null, reason: `price lookup failed: ${err?.message || String(err)}` };
    }
  };
}

// ── Estimates ──

export type Confidence = "exact" | "approximate" | "unknown";

export interface Estimate {
  usd: number | null;
  confidence: Confidence;
  basis: string;
}

const RESOLUTIONS: Record<string, [number, number]> = {
  "360p": [640, 360],
  "480p": [854, 480],
  "540p": [960, 540],
  "720p": [1280, 720],
  "1080p": [1920, 1080],
  "1440p": [2560, 1440],
  "2k": [2560, 1440],
  "4k": [3840, 2160],
  "2160p": [3840, 2160],
};

const VIDEO_FPS = 24;

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function imageCount(input: Record<string, any>): number {
  const n = toNumber(input.num_images) ?? toNumber(input.max_images) ?? 1;
  return n > 0 ? Math.ceil(n) : 1;
}

function megapixels(input: Record<string, any>): number | null {
  const size = input.image_size;
  if (size && typeof size === "object") {
    const w = toNumber(size.width);
    const h = toNumber(size.height);
    if (w && h) return Math.max(1, Math.ceil((w * h) / 1_000_000));
  }
  return null;
}

function unknown(basis: string): Estimate {
  return { usd: null, confidence: "unknown", basis };
}

// ── Reference-image fees ──
//
// Some endpoints charge for each reference image on top of the unit price that
// fal's pricing API reports. That fee is not in the pricing API, so the known
// ones are listed here. Each was checked against fal's own request estimator.
//
//   bytedance/seedream/v5.5/edit: $0.012 per reference image, per output image
//     1 output, 1 reference  -> $0.042
//     1 output, 3 references -> $0.066
//     2 outputs, 3 references -> $0.132        (checked 2026-12-05)

interface InputImageFee {
  model: RegExp;
  usdPerReferencePerOutput: number;
}

const INPUT_IMAGE_FEES: InputImageFee[] = [
  { model: /^bytedance\/seedream\/v5\.5\/edit$/, usdPerReferencePerOutput: 0.012 },
];

/** How many reference images a request attaches. */
export function referenceImageCount(input: Record<string, any>): number {
  let n = 0;
  if (Array.isArray(input.image_urls)) {
    n += input.image_urls.filter((u: unknown) => typeof u === "string" && u).length;
  }
  if (typeof input.image_url === "string" && input.image_url) n += 1;
  return n;
}

/** Add any known reference-image fee to a base estimate. */
export function withInputImageFees(
  estimate: Estimate,
  modelId: string,
  input: Record<string, any>
): Estimate {
  if (estimate.usd === null) return estimate;
  const fee = INPUT_IMAGE_FEES.find((f) => f.model.test(modelId));
  if (!fee) return estimate;
  const refs = referenceImageCount(input);
  if (refs === 0) return estimate;
  const outputs = imageCount(input);
  const extra = fee.usdPerReferencePerOutput * refs * outputs;
  return {
    usd: Math.round((estimate.usd + extra) * 1_000_000) / 1_000_000,
    confidence: estimate.confidence,
    basis:
      `${estimate.basis} + ${refs} reference image(s) x $${fee.usdPerReferencePerOutput}` +
      (outputs > 1 ? ` x ${outputs} outputs` : ""),
  };
}

/** Turn a unit price and a request's input into a dollar estimate. */
export function estimateFromPrice(
  price: PriceInfo | null,
  modelId: string,
  input: Record<string, any>,
  reason?: string
): Estimate {
  if (!price) return unknown(reason || "no price available for this model");
  if (price.currency && price.currency.toUpperCase() !== "USD") {
    return unknown(`priced in ${price.currency}, not USD`);
  }

  const unit = price.unit.trim().toLowerCase();
  const p = price.unit_price;
  const money = (usd: number) => Math.round(usd * 1_000_000) / 1_000_000;

  // Per image.
  if (/^images?$/.test(unit)) {
    const n = imageCount(input);
    return { usd: money(p * n), confidence: "exact", basis: `${n} image(s) x $${p}` };
  }
  // Generic "units": one unit per output for image models at standard sizes.
  if (/^units?$/.test(unit)) {
    const n = imageCount(input);
    return {
      usd: money(p * n),
      confidence: "approximate",
      basis: `${n} unit(s) x $${p} (larger sizes may bill more units)`,
    };
  }
  // Per megapixel.
  if (/megapixel/.test(unit)) {
    const n = imageCount(input);
    const mp = megapixels(input);
    if (mp === null) {
      return {
        usd: money(p * n),
        confidence: "approximate",
        basis: `${n} image(s) x 1 MP x $${p} (size not given as width/height)`,
      };
    }
    return {
      usd: money(p * n * mp),
      confidence: "approximate",
      basis: `${n} image(s) x ${mp} MP x $${p}`,
    };
  }
  // Per 1,000 video tokens: tokens = width x height x fps x seconds / 1024.
  const tokenUnit = unit.match(/^(\d+)?\s*(k)?\s*tokens?$/);
  if (tokenUnit) {
    const per = (toNumber(tokenUnit[1]) ?? 1) * (tokenUnit[2] ? 1000 : 1);
    const looksLikeVideo =
      /video/.test(modelId) || input.duration !== undefined || input.resolution !== undefined;
    if (!looksLikeVideo) return unknown(`token-priced model that does not look like video`);
    const seconds = toNumber(input.duration);
    if (seconds === null) return unknown(`video duration not given as a number`);
    const resKey = String(input.resolution ?? "720p").toLowerCase();
    const dims = RESOLUTIONS[resKey];
    if (!dims) return unknown(`unrecognised resolution "${input.resolution}"`);
    const tokens = (dims[0] * dims[1] * VIDEO_FPS * seconds) / 1024;
    return {
      usd: money((tokens / per) * p),
      confidence: "approximate",
      basis: `${seconds}s at ${resKey}, about ${Math.round(tokens).toLocaleString("en-US")} tokens x $${p}/${per}`,
    };
  }
  // Per second.
  if (/^seconds?$/.test(unit)) {
    const seconds = toNumber(input.duration);
    if (seconds === null) return unknown(`duration not given as a number`);
    return { usd: money(p * seconds), confidence: "approximate", basis: `${seconds}s x $${p}` };
  }
  // Per video.
  if (/^videos?$/.test(unit)) {
    const n = toNumber(input.num_videos) ?? 1;
    return { usd: money(p * n), confidence: "approximate", basis: `${n} video(s) x $${p}` };
  }

  return unknown(`unrecognised billing unit "${price.unit}"`);
}

// ── Ledger ──

export interface LedgerEntry {
  ts: string; // ISO timestamp (UTC)
  month: string; // YYYY-MM in the machine's local time
  kind: "run" | "submit" | "void";
  model: string;
  usd: number; // 0 when the cost could not be estimated
  confidence: Confidence;
  basis: string;
  request_id?: string;
}

export function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function getLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.FAL_SPEND_LEDGER ||
    path.join(os.homedir(), ".config", "fal-mcp", "spend-ledger.jsonl")
  );
}

export function getCheckinStep(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FAL_SPEND_CHECKIN_USD;
  if (raw === undefined || raw.trim() === "") return 5;
  const n = Number(raw);
  // 0, negative or non-numeric (for example "off") disables check-ins.
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export async function readLedger(file: string): Promise<LedgerEntry[]> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const entries: LedgerEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.month === "string" && typeof e.usd === "number") entries.push(e);
    } catch {
      // Skip a damaged line rather than losing the whole ledger.
    }
  }
  return entries;
}

const micro = (usd: number) => Math.round(usd * 1_000_000);

export function monthTotal(entries: LedgerEntry[], month: string): number {
  let sum = 0;
  for (const e of entries) if (e.month === month) sum += micro(e.usd);
  return sum / 1_000_000;
}

export interface MonthSummary {
  month: string;
  usd: number;
  generations: number;
  unpriced: number;
}

export function monthlySummaries(entries: LedgerEntry[]): MonthSummary[] {
  const byMonth = new Map<string, { micro: number; generations: number; unpriced: number }>();
  for (const e of entries) {
    const m = byMonth.get(e.month) ?? { micro: 0, generations: 0, unpriced: 0 };
    m.micro += micro(e.usd);
    if (e.kind === "void") m.generations -= 1;
    else {
      m.generations += 1;
      if (e.confidence === "unknown") m.unpriced += 1;
    }
    byMonth.set(e.month, m);
  }
  return [...byMonth.entries()]
    .map(([month, m]) => ({
      month,
      usd: m.micro / 1_000_000,
      generations: Math.max(0, m.generations),
      unpriced: m.unpriced,
    }))
    .sort((a, b) => (a.month < b.month ? 1 : -1));
}

/** True when adding `add` takes `total` to or past the next multiple of `step`. */
export function crossesLine(total: number, add: number, step: number): boolean {
  if (!(step > 0)) return false;
  const s = micro(step);
  return Math.floor(micro(total + add) / s) > Math.floor(micro(total) / s);
}

export function nextLine(total: number, step: number): number | null {
  if (!(step > 0)) return null;
  const s = micro(step);
  return ((Math.floor(micro(total) / s) + 1) * s) / 1_000_000;
}

export const usd = (n: number) => `$${n.toFixed(2)}`;

// ── Report ──

/** YYYY-MM-DD HH:MM in the machine's local time, to match the month boundaries. */
export function localStamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(
    date.getHours()
  )}:${two(date.getMinutes())}`;
}

export function renderReport(entries: LedgerEntry[], now: Date, step: number): string {
  const month = monthKey(now);
  const total = monthTotal(entries, month);
  const summaries = monthlySummaries(entries);
  const current = summaries.find((s) => s.month === month);
  const line = nextLine(total, step);
  const stamp = localStamp(now);

  const out: string[] = [];
  out.push("# fal.ai Spend", "");
  out.push(
    "Written by the fal MCP server. Amounts are estimates from fal's list prices, not invoices, and only cover requests made through this server. One request can produce several files. Times are local.",
    ""
  );
  out.push(`Last updated: ${stamp}`, "");
  out.push(`## This Month (${month})`, "");
  out.push(`Estimated spend: ${usd(total)}`);
  out.push(`Paid requests: ${current?.generations ?? 0}`);
  if (current?.unpriced) out.push(`Requests with no price estimate: ${current.unpriced}`);
  out.push(line === null ? "Check-ins: off" : `Next check-in at: ${usd(line)}`, "");

  const rows = entries.filter((e) => e.month === month);
  if (rows.length) {
    out.push("| When | Model | Estimate | Basis |", "|---|---|---|---|");
    for (const e of rows) {
      const parsed = new Date(e.ts);
      const when = Number.isNaN(parsed.getTime()) ? e.ts : localStamp(parsed);
      const amount =
        e.kind === "void" ? `-${usd(-e.usd)} (cancelled)` : e.confidence === "unknown" ? "unknown" : usd(e.usd);
      out.push(`| ${when} | \`${e.model}\` | ${amount} | ${e.basis.replace(/\|/g, "/")} |`);
    }
    out.push("");
  }

  out.push("## Monthly Totals", "");
  if (summaries.length) {
    out.push("| Month | Paid requests | Estimated spend |", "|---|---|---|");
    for (const s of summaries) out.push(`| ${s.month} | ${s.generations} | ${usd(s.usd)} |`);
  } else {
    out.push("No spend recorded yet.");
  }
  out.push("");
  return out.join("\n");
}

export interface ReportStatus {
  configured: boolean;
  path?: string;
  error?: string;
}

// ── Tracker ──

export interface PreflightOk {
  ok: true;
  estimate: Estimate;
  monthTotal: number;
}
export interface PreflightBlocked {
  ok: false;
  message: string;
}

interface Pending {
  fingerprint: string;
  expires: number;
}

const CONFIRMATION_TTL_MS = 15 * 60 * 1000;

function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function requestFingerprint(kind: string, model: string, input: Record<string, any>): string {
  return crypto.createHash("sha256").update(`${kind}\n${model}\n${canonical(input)}`).digest("hex");
}

export interface SpendTrackerOptions {
  env?: NodeJS.ProcessEnv;
  priceLookup?: PriceLookup;
  now?: () => Date;
  log?: (message: string) => void;
}

export class SpendTracker {
  private env: NodeJS.ProcessEnv;
  private lookup: PriceLookup;
  private now: () => Date;
  private log: (message: string) => void;
  private pending = new Map<string, Pending>();

  constructor(opts: SpendTrackerOptions = {}) {
    this.env = opts.env ?? process.env;
    this.lookup = opts.priceLookup ?? createPriceLookup(this.env);
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((m) => console.error(m));
  }

  get step(): number {
    return getCheckinStep(this.env);
  }

  async estimate(model: string, input: Record<string, any>): Promise<Estimate> {
    const { price, reason } = await this.lookup(model);
    return withInputImageFees(estimateFromPrice(price, model, input, reason), model, input);
  }

  async currentMonthTotal(): Promise<number> {
    const entries = await readLedger(getLedgerPath(this.env));
    return monthTotal(entries, monthKey(this.now()));
  }

  /**
   * Decide whether a paid request may run now. A request that would cross the
   * next check-in line, or whose cost cannot be estimated, is held until it is
   * resent with the one-time confirmation code issued for that exact request.
   */
  async preflight(
    kind: "run" | "submit",
    model: string,
    input: Record<string, any>,
    confirmation?: string
  ): Promise<PreflightOk | PreflightBlocked> {
    const estimate = await this.estimate(model, input);
    const total = await this.currentMonthTotal();
    const step = this.step;
    if (step <= 0) return { ok: true, estimate, monthTotal: total };

    const needsCheckin =
      estimate.usd === null ? true : crossesLine(total, estimate.usd, step);
    if (!needsCheckin) return { ok: true, estimate, monthTotal: total };

    const fingerprint = requestFingerprint(kind, model, input);
    const nowMs = this.now().getTime();
    for (const [code, p] of this.pending) if (p.expires <= nowMs) this.pending.delete(code);

    if (confirmation) {
      const p = this.pending.get(confirmation.trim().toUpperCase());
      if (p && p.fingerprint === fingerprint) {
        this.pending.delete(confirmation.trim().toUpperCase());
        return { ok: true, estimate, monthTotal: total };
      }
      // Fall through and issue a fresh code: the old one was wrong, expired, or
      // belonged to a different request.
    }

    const code = crypto.randomBytes(4).toString("hex").toUpperCase();
    this.pending.set(code, { fingerprint, expires: nowMs + CONFIRMATION_TTL_MS });

    const question =
      estimate.usd === null
        ? `The cost of this generation cannot be estimated (${estimate.basis}). You have spent ${usd(total)} this month. Do you want to proceed?`
        : `After this ${usd(estimate.usd)} generation you will have spent ${usd(total + estimate.usd)} this month. Do you want to proceed?`;
    const stale = confirmation
      ? "The confirmation code supplied does not match this request or has expired.\n"
      : "";

    return {
      ok: false,
      message:
        `SPEND CHECK-IN REQUIRED. Nothing was submitted and nothing was charged.\n` +
        stale +
        `\n${question}\n\n` +
        `Ask the user this question and wait for their answer. Do not answer it on their behalf. ` +
        `If they agree, send this exact request again with spend_confirmation set to "${code}". ` +
        `The code works once, for this request only, for 15 minutes.` +
        (estimate.usd !== null ? `\nEstimate basis: ${estimate.basis}.` : ""),
    };
  }

  /** Record a successful (or submitted) paid generation and refresh the report. */
  async record(
    kind: "run" | "submit",
    model: string,
    estimate: Estimate,
    requestId?: string
  ): Promise<void> {
    const now = this.now();
    await this.append({
      ts: now.toISOString(),
      month: monthKey(now),
      kind,
      model,
      usd: estimate.usd ?? 0,
      confidence: estimate.confidence,
      basis: estimate.basis,
      ...(requestId ? { request_id: requestId } : {}),
    });
  }

  /** Reverse the entry for a job that was cancelled before it ran. */
  async voidRequest(requestId: string): Promise<boolean> {
    const entries = await readLedger(getLedgerPath(this.env));
    const original = entries.find((e) => e.request_id === requestId && e.kind === "submit");
    const already = entries.some((e) => e.request_id === requestId && e.kind === "void");
    if (!original || already) return false;
    const now = this.now();
    await this.append({
      ts: now.toISOString(),
      // Reverse it in the month it was charged to.
      month: original.month,
      kind: "void",
      model: original.model,
      usd: -original.usd,
      confidence: original.confidence,
      basis: "cancelled before running",
      request_id: requestId,
    });
    return true;
  }

  private async append(entry: LedgerEntry): Promise<void> {
    const file = getLedgerPath(this.env);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, JSON.stringify(entry) + "\n", "utf8");
    } catch (err: any) {
      // Never fail a generation that has already been paid for.
      this.log(`[fal] Could not write spend ledger ${file}: ${err?.message || err}`);
      return;
    }
    await this.writeReport();
  }

  /**
   * Rewrite the Markdown report, if one is configured.
   *
   * The report path comes from the user's configuration, like the ledger path,
   * not from a tool argument, so it is not checked against the folder
   * allow-list. Writing it does not make its folder readable or writable for
   * anything else: only this one file is ever touched.
   */
  async writeReport(): Promise<ReportStatus> {
    const target = (this.env.FAL_SPEND_REPORT || "").trim();
    if (!target) return { configured: false };
    try {
      if (!path.isAbsolute(target)) {
        throw new Error("FAL_SPEND_REPORT must be an absolute path");
      }
      const file = path.resolve(target);
      // Do not create missing folders: a mistyped path should be an error the
      // user sees, not a stray directory tree.
      const folder = path.dirname(file);
      let stat;
      try {
        stat = await fs.stat(folder);
      } catch {
        throw new Error(`folder does not exist: ${folder}`);
      }
      if (!stat.isDirectory()) throw new Error(`not a folder: ${folder}`);
      const entries = await readLedger(getLedgerPath(this.env));
      await fs.writeFile(file, renderReport(entries, this.now(), this.step), "utf8");
      return { configured: true, path: file };
    } catch (err: any) {
      const error = err?.message || String(err);
      this.log(`[fal] Could not write spend report ${target}: ${error}`);
      return { configured: true, path: target, error };
    }
  }

  async summary(): Promise<string> {
    const entries = await readLedger(getLedgerPath(this.env));
    const now = this.now();
    const month = monthKey(now);
    const total = monthTotal(entries, month);
    const step = this.step;
    const line = nextLine(total, step);
    const lines = [
      `Estimated fal spend for ${month}: ${usd(total)}`,
      line === null ? "Check-ins: off" : `Next check-in at: ${usd(line)} (every ${usd(step)})`,
      "",
      "Monthly totals:",
    ];
    const summaries = monthlySummaries(entries);
    if (!summaries.length) lines.push("  (no spend recorded yet)");
    for (const s of summaries) {
      const noun = s.generations === 1 ? "paid request" : "paid requests";
      lines.push(`  ${s.month}  ${usd(s.usd)}  (${s.generations} ${noun})`);
    }

    // Refresh the report and say plainly whether that worked.
    const report = await this.writeReport();
    lines.push("");
    if (!report.configured) {
      lines.push("Report file: not configured (set FAL_SPEND_REPORT to write one).");
    } else if (report.error) {
      lines.push(`Report file: NOT written to ${report.path} (${report.error}).`);
    } else {
      lines.push(`Report file: ${report.path} (updated just now).`);
    }
    lines.push(`Ledger file: ${getLedgerPath(this.env)}`);

    lines.push(
      "",
      "Amounts are estimates from fal's list prices and only cover requests made through this server. One request can produce several files."
    );
    return lines.join("\n");
  }
}
