// Yahoo! Auctions Japan scheduled checker. Node 22, no dependencies.
// The same file runs on GitHub Actions and on the Windows PC; both share one state file in the
// GitHub repo, so a listing is notified once by whichever side sees it first.
//
// Notifications go to the ntfy app, prices in rupiah (BCA bank notes selling rate):
//   BARU          - every new Yahoo! Auctions listing whose title passes the filter
//   SEGERA TUTUP  - an auction that closes within endingSoonMinutes (once per auction)
//
// Name, keywords and filters are not in this repo: on GitHub Actions they come from the
// WATCH_CONFIG secret (base64 of config.json), on the PC from a local config.json (not committed).
// PC-only settings (ntfy topic, repo, loop): local.json.
// Flags: --once (single check)  --dry (show filter verdicts, send nothing)  --test-phone
// Env on GitHub Actions: NTFY_TOPIC, WATCH_CONFIG, GITHUB_TOKEN, GITHUB_REPOSITORY, CHECKS, INTERVAL_SEC

import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const ARGS = new Set(process.argv.slice(2));
const ON_ACTIONS = !!process.env.GITHUB_ACTIONS;
const readJson = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const d = new Date(Date.now() + 7 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  const line = `[${d}] ${msg}`;
  console.log(line);
  if (!ON_ACTIONS && !ARGS.has("--dry")) try { appendFileSync(join(DIR, "watcher.log"), line + "\n"); } catch {}
}

// ---------- settings ----------
const config = process.env.WATCH_CONFIG
  ? JSON.parse(Buffer.from(process.env.WATCH_CONFIG.trim(), "base64").toString("utf8").replace(/^﻿/, ""))
  : readJson(join(DIR, "config.json"));
// Public Actions logs: the runner replaces these words with *** wherever they would appear.
if (ON_ACTIONS) for (const v of [config.productName, ...config.keywords, ...config.mustMatch]) if (v && v.length > 3) console.log(`::add-mask::${v}`);
const LOCAL_FILE = join(DIR, "local.json");
const local = existsSync(LOCAL_FILE) ? readJson(LOCAL_FILE) : {};
if (!ON_ACTIONS && !local.ntfyTopic && !process.env.NTFY_TOPIC) {
  // Generated once on this PC and kept in local.json, which never goes to GitHub.
  local.ntfyTopic = "w-" +[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  writeFileSync(LOCAL_FILE, JSON.stringify(local, null, 2) + "\n");
}
const NTFY_TOPIC = (process.env.NTFY_TOPIC || local.ntfyTopic || "").trim();
const REPO = process.env.GITHUB_REPOSITORY || local.githubRepo || "";
const STATE_PATH = config.stateFile || "state.json";
const NAME = config.productName || "Item";
const ENDING_MIN = Number(config.endingSoonMinutes ?? 120);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const searchUrl = (kw, s1 = "new", o1 = "d") =>
  "https://auctions.yahoo.co.jp/search/search?p=" + encodeURIComponent(kw) + `&s1=${s1}&o1=${o1}&n=100`;
const SEARCH_PAGE = searchUrl(config.keywords[0]);

// ---------- title filter ----------
const norm = (s) => (s || "").normalize("NFKC").toLowerCase().replace(/[\s\-_.・]/g, "");
const MUST = config.mustMatch.map(norm);
const EXCLUDE = (config.exclude || []).map(norm);
// Only the complete car is reported, never loose bits (bodies, stickers, parts, goods), with the
// same rules as the Mercari watcher: partKeep phrases are removed, then partExclude, then a title
// with partWord counts as a part unless it also has wholeWord.
const PART_EXCLUDE = (config.partExclude || []).map(norm);
const PART_KEEP = (config.partKeep || []).map(norm);
const PART_WORD = norm(config.partWord || ""), WHOLE_WORD = norm(config.wholeWord || "");
function isTarget(name) {
  let n = norm(name);
  if (EXCLUDE.some((x) => n.includes(x))) return false;
  if (!MUST.some((m) => n.includes(m))) return false;
  for (const k of PART_KEEP) n = n.split(k).join("");
  if (PART_EXCLUDE.some((x) => n.includes(x))) return false;
  if (PART_WORD && n.includes(PART_WORD) && !(WHOLE_WORD && n.includes(WHOLE_WORD))) return false;
  return true;
}

// ---------- edition label (shown in the notification, never filters anything) ----------
// Item numbers from the config win; otherwise seller words: 当時物 (vintage) vs 再販/復刻
// (re-release). ntfy turns the tag into an emoji.
function era(name) {
  const E = config.era;
  if (!E) return { label: "", tag: "new" };
  const n = (name || "").normalize("NFKC");
  const hasOld = E.old.codes.some((c) => n.includes(c)), hasNew = E.reissue.codes.some((c) => n.includes(c));
  let old = hasOld && !hasNew, reissue = hasNew && !hasOld;
  if (!hasOld && !hasNew) {
    const o = /当時物|当時もの/.test(n), r = /再販|復刻/.test(n);
    old = o && !r; reissue = r && !o;
  }
  if (old) return { label: E.old.label, tag: "jp", jp: true };
  if (reissue) return { label: E.reissue.label, tag: "repeat" };
  return { label: E.unknownLabel || "", tag: "grey_question" };
}

// ---------- polite requests ----------
// Never burst a site. Requests to one host are at least 1.5-3 s apart, and an HTTP 429 or 403
// ("too many requests" / "refused") puts that host on a cooldown: 30 minutes, doubling up to
// 6 hours, during which it is not contacted at all. A good answer resets the cooldown.
const hosts = new Map(); // host -> { last, until, backoff }
class Cooldown extends Error {}
async function politeFetch(url, init = {}) {
  const host = new URL(url).host;
  const h = hosts.get(host) || { last: 0, until: 0, backoff: 0 };
  hosts.set(host, h);
  if (Date.now() < h.until) throw new Cooldown(`${host} sedang dijeda sampai ${toWib(h.until)}`);
  const wait = h.last + 1500 + Math.random() * 1500 - Date.now();
  if (wait > 0) await sleep(wait);
  h.last = Date.now();
  const res = await fetch(url, init);
  const label = SITE_LABELS[host] || host, where = ON_ACTIONS ? "GitHub" : "PC";
  if (res.status === 429 || res.status === 403) {
    h.backoff = Math.min(h.backoff ? h.backoff * 2 : 30 * 60000, 6 * 3600000);
    h.until = Date.now() + h.backoff;
    if (!h.alerted) {
      h.alerted = true;
      await notify({
        title: `IP dibatasi oleh ${label} (${where})`,
        message: lines(`${label} membalas HTTP ${res.status} (terlalu banyak permintaan).`,
          `Watcher berhenti menghubungi ${label} sampai ${toWib(h.until)}, lalu mencoba lagi sekali. Notif listing dari situs ini tertunda selama jeda.`),
        tags: ["warning"], priority: 3,
      });
    }
    throw new Cooldown(`${host} membalas HTTP ${res.status}; dijeda ${Math.round(h.backoff / 60000)} menit sampai ${toWib(h.until)}`);
  }
  if (res.ok) {
    h.backoff = 0;
    if (h.alerted) {
      h.alerted = false;
      await notify({ title: `Pulih: ${label} bisa diakses lagi (${where})`, message: "Pencarian berjalan normal lagi.", tags: ["white_check_mark"], priority: 3 });
    }
  }
  return res;
}
const SITE_LABELS = { "auctions.yahoo.co.jp": "Yahoo Auctions", "paypayfleamarket.yahoo.co.jp": "Yahoo Flea Market", "api.mercari.jp": "Mercari", "gql.tokopedia.com": "Tokopedia" };

// ---------- platforms ----------
// Two different websites. Every listing notification starts with its flag, and its link always
// points to the same website as the flag.
const PLATFORMS = {
  AUC: { flag: "AUC", site: "Yahoo Auctions", host: "auctions.yahoo.co.jp", link: (id) => `https://auctions.yahoo.co.jp/jp/auction/${id}` },
  FM: { flag: "FM", site: "Yahoo Flea Market", host: "paypayfleamarket.yahoo.co.jp", link: (id) => `https://paypayfleamarket.yahoo.co.jp/item/${id}` },
};
function platformOf(it) {
  const p = it.isFleamarketItem || (it.seller && it.seller.type === "FLEAMARKET") ? PLATFORMS.FM : PLATFORMS.AUC;
  return { platform: p, flea: p === PLATFORMS.FM, url: p.link(it.auctionId) };
}
// Last guard before sending: the link's website must be the flag's website.
const linkMatches = (n) => { try { return new URL(n.url).host === n.platform.host; } catch { return false; } };

// ---------- Yahoo! Auctions search ----------
// The search page is a Next.js page; the listings are in its __NEXT_DATA__ JSON.
// s1=new&o1=d: newest first.  s1=end&o1=a: closing soonest first.
async function searchYahoo(keyword, s1 = "new", o1 = "d") {
  const res = await politeFetch(searchUrl(keyword, s1, o1), { headers: { "User-Agent": UA, "Accept-Language": "ja" }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const m = (await res.text()).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("Yahoo: data listing tidak ditemukan di halaman");
  const listing = JSON.parse(m[1])?.props?.pageProps?.initialState?.search?.items?.listing;
  if (!listing || !Array.isArray(listing.items)) throw new Error("Yahoo: format halaman berubah");
  return listing.items.map((it) => ({
    id: String(it.auctionId),
    name: it.title,
    price: Number(it.price),
    // Yahoo!フリマ (flea market) items show up in auction search but only open on the flea market
    // site. The platform decides both the [AUC]/[FM] flag and the link, so they can never differ.
    ...platformOf(it),
    thumb: it.imageUrl,
    auction: !it.isFixedPrice,
    buyNow: it.buyNowPrice ? Number(it.buyNowPrice) : 0,
    bids: Number(it.bidCount || 0),
    end: Date.parse(it.endTime || "") || 0,
    cond: it.itemCondition || "",
  }));
}

// Every keyword newest first, plus closing-soonest for the SEGERA TUTUP lane. A failing request
// does not block the others; only when all of them fail is the check counted as failed.
async function collect() {
  const byId = new Map();
  const errors = [];
  let calls = 0;
  for (const kw of config.keywords) {
    for (const [s1, o1] of [["new", "d"], ["end", "a"]]) {
      calls++;
      try {
        for (const it of await searchYahoo(kw, s1, o1)) if (!byId.has(it.id)) byId.set(it.id, it);
      } catch (e) {
        if (e instanceof Cooldown) return { cooled: e.message }; // stop contacting the site at once
        errors.push(`${kw} (${s1}): ${e.message}`);
      }
    }
  }
  return { items: [...byId.values()].filter((it) => isTarget(it.name)), errors, allFailed: errors.length === calls };
}

// "2026-11-15T20:31:06+09:00" -> "Minggu, 15 Nov 2026 18:31 WIB" (UTC+7)
const ID_DAYS = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
const ID_MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
function toWib(t) {
  if (!t) return "";
  const d = new Date(t + 7 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, "0");
  return `${ID_DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${ID_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} WIB`;
}
function left(t) {
  const m = Math.max(0, Math.round((t - Date.now()) / 60000));
  return m >= 60 ? `${Math.floor(m / 60)} jam ${m % 60} menit` : `${m} menit`;
}

// ---------- rupiah rate (rupiah per 1 yen) ----------
// Every price is always shown in rupiah. Rate sources, in this order:
//   1. BCA bank notes selling rate (3 attempts)   2. last BCA rate stored in the state file
//   3. market mid rate (open.er-api.com, then frankfurter)   4. FALLBACK_RATE
// rateLine() says which one was used.
const FALLBACK_RATE = 116;
let rateCache = null; // { sell, asOf, at, src: "bca" | "stored" | "market" | "fixed" }
async function fetchBcaRate() {
  const res = await fetch("https://www.bca.co.id/id/informasi/kurs", { headers: { "User-Agent": UA, "Accept-Language": "id" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`BCA HTTP ${res.status}`);
  const html = await res.text();
  const row = html.match(/<tr[^>]*code="JPY"[\s\S]*?rate-type="BankNotes-sell">\s*<p>\s*([\d.,]+)\s*<\/p>/);
  if (!row) throw new Error("BCA: baris JPY bank notes tidak ditemukan");
  const sell = Number(row[1].replace(/\./g, "").replace(",", "."));
  if (!(sell > 20 && sell < 1000)) throw new Error(`BCA: nilai kurs tidak wajar (${row[1]})`);
  const when = html.match(/<span>Bank Notes<\/span>\s*<br\s*\/?>\s*<span[^>]*>([^<]+)<\/span>/);
  return { sell, asOf: when ? when[1].trim() : "" };
}
async function fetchMarketRate() {
  for (const url of ["https://open.er-api.com/v6/latest/JPY", "https://api.frankfurter.dev/v1/latest?base=JPY&symbols=IDR"]) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
      const v = r.ok ? Number(((await r.json()).rates || {}).IDR) : 0;
      if (v > 20 && v < 1000) return Math.round(v * 100) / 100;
    } catch {}
  }
  return 0;
}

// A BCA rate is reused for an hour. Without one, BCA is tried again on every check.
async function getRate(state) {
  if (rateCache && rateCache.src === "bca" && Date.now() - rateCache.at < 3600 * 1000) return rateCache;
  let err = "";
  for (let i = 0; i < 3; i++) {
    try { return (rateCache = { ...(await fetchBcaRate()), at: Date.now(), src: "bca" }); }
    catch (e) { err = e.message; if (i < 2) await sleep(3000); }
  }
  log(`Kurs BCA gagal diambil 3x: ${err}`);
  if (rateCache && rateCache.src === "bca") return rateCache; // older BCA rate read by this process
  if (state && state.rate && state.rate.sell > 0) return (rateCache = { sell: state.rate.sell, asOf: state.rate.asOf || "", at: 0, src: "stored" });
  const mid = await fetchMarketRate();
  if (mid) return (rateCache = { sell: mid, asOf: "", at: 0, src: "market" });
  return (rateCache = { sell: Number(config.fallbackRate) || FALLBACK_RATE, asOf: "", at: 0, src: "fixed" });
}
const dots = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const rp = (yen, rate) => `Rp ${dots(yen * (rate ? rate.sell : Number(config.fallbackRate) || FALLBACK_RATE))}`;
function rateLine(rate) {
  const v = (n) => `Rp ${String(n).replace(".", ",")}/yen`;
  if (!rate) return `Kurs perkiraan ${v(Number(config.fallbackRate) || FALLBACK_RATE)} (kurs tidak terbaca)`;
  const when = rate.asOf ? ` (${rate.asOf})` : "";
  if (rate.src === "stored") return `Kurs jual bank notes BCA tersimpan: ${v(rate.sell)}${when}, situs BCA sedang tidak bisa diakses`;
  if (rate.src === "market") return `Kurs pasar ${v(rate.sell)} (cadangan, situs BCA sedang tidak bisa diakses)`;
  if (rate.src === "fixed") return `Kurs perkiraan ${v(rate.sell)} (situs BCA dan kurs cadangan sedang tidak bisa diakses)`;
  return `Kurs jual bank notes BCA: ${v(rate.sell)}${when}`;
}
const lines = (...xs) => xs.filter(Boolean).join("\n");

// ---------- notifications ----------
function toast(title, message, url, image) {
  if (ON_ACTIONS || process.platform !== "win32" || local.toast === false) return;
  const data = Buffer.from(JSON.stringify({ title, message, url: url || "", image: image || "" }), "utf8").toString("base64");
  execFile("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(DIR, "toast.ps1"), "-Data", data], { windowsHide: true }, () => {});
}
// A tap on a phone notification opens the radar on that item; the button still opens the listing.
const RADAR = "https://ghilmanramaputra.github.io/AN-APG-71/";
function radarLink(url, title, message, image) {
  const m = String(url).match(/^https:\/\/(?:jp\.mercari\.com\/(item|shops\/product)|(?:page\.)?auctions\.yahoo\.co\.jp\/(?:jp\/)?(auction)|paypayfleamarket\.yahoo\.co\.jp\/(item))\/([A-Za-z0-9]{5,40})/);
  if (!m) return /^https:\/\/(jp\.mercari\.com|auctions\.yahoo\.co\.jp|paypayfleamarket\.yahoo\.co\.jp)\/search/.test(url) ? RADAR : url;
  const kind = m[1] === "shops/product" ? "shop" : m[1] ? "mercari" : m[2] || "flea";
  return RADAR + "#" + new URLSearchParams({ l: kind + "/" + m[4], t: title || "", m: String(message || "").slice(0, 200), i: image || "" });
}

async function notify({ title, message, url, image, tags = ["racing_car"], priority = 4, linkLabel = "Buka listing" }) {
  toast(title, message, url, image);
  const payload = { topic: NTFY_TOPIC, title, message, priority, tags };
  if (url) { payload.click = radarLink(url, title, message, image); payload.actions = [{ action: "view", label: linkLabel, url }]; }
  if (image) payload.attach = image;
  try {
    const r = await fetch(local.ntfyServer || "https://ntfy.sh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (!r.ok) log(`ntfy HTTP ${r.status}`);
  } catch (e) { log(`Kirim ke HP gagal: ${e.message}`); }
}

// Body lines of a listing: what kind of sale it is, bids, buy-now price, closing time.
function detail(n, rate) {
  if (!n.auction) return lines(n.name, `Platform: ${n.platform.site}`, `Harga tetap, bisa langsung dibeli${n.cond === "NEW" ? " (baru)" : ""}`, rateLine(rate));
  return lines(n.name, `Platform: ${n.platform.site}`,
    `Lelang: harga saat ini ${rp(n.price, rate)}, ${n.bids} bid`,
    n.buyNow && n.buyNow !== n.price && `Bisa beli langsung: ${rp(n.buyNow, rate)}`,
    n.end && `Tutup: ${toWib(n.end)} (${left(n.end)} lagi)`,
    rateLine(rate));
}

// ---------- shared state ----------
// With a repo configured the state file lives in that GitHub repo and is shared by the PC and the
// GitHub watcher. Without one (local testing) a state.json next to this script is used.
let ghToken = process.env.GITHUB_TOKEN || "";
function getToken() {
  if (ghToken || !REPO) return ghToken;
  try { ghToken = execFileSync(local.ghExe || "gh", ["auth", "token"], { encoding: "utf8", windowsHide: true }).trim(); }
  catch { log("Token GitHub tidak terbaca (gh auth login belum dilakukan?); pakai catatan lokal."); }
  return ghToken;
}
const LOCAL_STATE = join(DIR, "state.json");
const GH_URL = `https://api.github.com/repos/${REPO}/contents/${STATE_PATH}`;
const ghHeaders = () => ({ Authorization: `Bearer ${ghToken}`, Accept: "application/vnd.github+json", "User-Agent": "yhoobakku" });
// ids: listings already notified; reminded: auctions that got their SEGERA TUTUP message;
// fails: failed checks in a row; rate: last BCA rate read ({sell, asOf}).
const parseState = (text) => {
  const s = JSON.parse(text.replace(/^﻿/, ""));
  return { ids: s.ids || null, reminded: s.reminded || [], fails: s.fails || 0, rate: s.rate || null, statusDate: s.statusDate || "" };
};
const emptyState = () => parseState("{}");

async function loadState() {
  if (!getToken()) return { state: existsSync(LOCAL_STATE) ? parseState(readFileSync(LOCAL_STATE, "utf8")) : emptyState(), sha: null };
  const r = await fetch(GH_URL, { headers: ghHeaders() });
  if (r.status === 404) return { state: emptyState(), sha: null };
  if (!r.ok) throw new Error(`GitHub GET ${r.status}`);
  const j = await r.json();
  return { state: parseState(Buffer.from(j.content, "base64").toString("utf8")), sha: j.sha };
}
async function updateState(mutate) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { state, sha } = await loadState();
    mutate(state);
    if (state.ids) state.ids = state.ids.slice(-3000);
    state.reminded = state.reminded.slice(-1000);
    const text = JSON.stringify(state) + "\n";
    if (!ghToken) { writeFileSync(LOCAL_STATE, text); return state; }
    const r = await fetch(GH_URL, {
      method: "PUT",
      headers: ghHeaders(),
      body: JSON.stringify({ message: "Update state", content: Buffer.from(text).toString("base64"), sha: sha || undefined }),
    });
    if (r.ok) return state;
    if (r.status === 403) throw new Error("GitHub PUT 403: aktifkan Settings > Actions > General > Workflow permissions > Read and write permissions");
    if (r.status !== 409 && r.status !== 422) throw new Error(`GitHub PUT ${r.status}`);
    await sleep(1000 + Math.random() * 2000); // the other watcher wrote at the same moment; reload and retry
  }
  throw new Error("Gagal menyimpan catatan setelah 5x");
}
const addIds = (ids, more) => [...new Set([...(ids || []), ...more])];
const STATUS_HOUR = Number(config.statusHourWib ?? 7);
const wibNow = () => new Date(Date.now() + 7 * 3600 * 1000); // read with the UTC getters
const wibDate = () => wibNow().toISOString().slice(0, 10);

// ---------- one check ----------
async function checkOnce() {
  const { state } = await loadState();
  const rate = await getRate(state);
  const found = await collect();
  if (found.cooled) { log(`Dilewati: ${found.cooled}`); return; } // our own pause, not a failure
  const { items, errors, allFailed } = found;

  if (errors.length) log(`Sebagian pencarian gagal: ${errors.join(" | ")}`);
  if (allFailed) {
    const s = await updateState((st) => { st.fails += 1; });
    log(`GAGAL (${s.fails}x berturut-turut)`);
    if (s.fails === 5) await notify({ title: `Watcher Yahoo ${NAME} bermasalah`, message: `5x gagal berturut-turut: ${errors[0]}`, url: SEARCH_PAGE, tags: ["rotating_light"] });
    return;
  }
  const rateChanged = !!(rate && rate.at && (!state.rate || state.rate.sell !== rate.sell || state.rate.asOf !== rate.asOf));
  const saveRate = (st) => { if (rateChanged) st.rate = { sell: rate.sell, asOf: rate.asOf }; };

  // First run: record what is already listed, notify nothing but a single "aktif" message.
  if (!state.ids) {
    await updateState((st) => { st.ids = addIds(st.ids, items.map((i) => i.id)); st.fails = 0; saveRate(st); });
    const auctions = items.filter((i) => i.auction).length;
    log(`Run pertama: ${items.length} listing dicatat.`);
    await notify({
      title: `Watcher Yahoo ${NAME} aktif`,
      message: lines(`${items.length} listing yang sedang tayang dicatat (${auctions} lelang, ${items.length - auctions} harga tetap).`,
        "Listing baru berikutnya akan dikirim ke sini.", ENDING_MIN > 0 && `Lelang yang tutup dalam ${ENDING_MIN} menit juga diingatkan.`),
      url: SEARCH_PAGE, tags: ["white_check_mark"],
    });
    return;
  }

  // Lane BARU
  const seen = new Set(state.ids);
  const fresh = items.filter((i) => !seen.has(i.id)).sort((a, b) => a.price - b.price);
  for (const n of fresh) {
    const e = era(n.name);
    if (!e.jp) continue; // only confirmed Japanese listings are notified; the id is still recorded
    if (!ON_ACTIONS) log(`BARU (${n.auction ? "lelang" : "harga tetap"}): ${n.price} yen | ${n.name} | ${n.url}`);
    await notify({
      title: `[${n.platform.flag}] ${NAME} baru (${n.auction ? "Lelang" : n.flea ? "Harga tetap" : "Beli Langsung"}) ${e.label}: ${rp(n.price, rate)}`,
      message: detail(n, rate), url: linkMatches(n) ? n.url : "", image: n.thumb, tags: [e.tag, n.auction ? "hammer" : "shopping_cart"],
      linkLabel: `Buka di ${n.platform.site}`,
    });
  }

  // Lane SEGERA TUTUP: an auction closing within ENDING_MIN minutes, once. A new listing that is
  // already this close already showed its closing time in the BARU message, so it only gets marked.
  const now = Date.now();
  const reminded = new Set(state.reminded);
  const freshIds = new Set(fresh.map((n) => n.id));
  const ending = ENDING_MIN > 0
    ? items.filter((i) => i.auction && i.end > now && i.end - now <= ENDING_MIN * 60000 && !reminded.has(i.id) && era(i.name).jp).sort((a, b) => a.end - b.end)
    : [];
  for (const n of ending.filter((n) => !freshIds.has(n.id))) {
    const e = era(n.name);
    if (!ON_ACTIONS) log(`SEGERA TUTUP (${left(n.end)}): ${n.price} yen, ${n.bids} bid | ${n.name} | ${n.url}`);
    await notify({
      title: `[${n.platform.flag}] SEGERA TUTUP ${left(n.end)} | ${NAME} ${e.label}: ${rp(n.price, rate)}`,
      message: detail(n, rate), url: linkMatches(n) ? n.url : "", image: n.thumb, tags: ["alarm_clock"], priority: 5,
      linkLabel: `Buka di ${n.platform.site}`,
    });
  }

  // Daily status, once a day on the first good check after STATUS_HOUR WIB: proof the search is running.
  const today = wibDate();
  const statusDue = wibNow().getUTCHours() >= STATUS_HOUR && state.statusDate !== today;
  if (statusDue) {
    const auc = items.filter((i) => i.auction).length, flea = items.filter((i) => i.flea).length;
    await notify({
      title: `Status harian: pencarian Yahoo ${NAME} berjalan normal`,
      message: lines(`${items.length} listing sedang dipantau: ${auc} lelang, ${flea} Yahoo Flea Market, ${items.length - auc - flea} beli langsung.`,
        `Akses ke Yahoo sehat (tidak dibatasi). Dicek dari ${ON_ACTIONS ? "GitHub" : "PC"}.`, rateLine(rate)),
      url: SEARCH_PAGE, tags: ["white_check_mark"], priority: 2,
    });
  }

  if (fresh.length || ending.length || rateChanged || state.fails || statusDue) {
    await updateState((st) => {
      st.ids = addIds(st.ids, fresh.map((n) => n.id));
      st.reminded = [...new Set([...st.reminded, ...ending.map((n) => n.id)])];
      st.fails = 0; saveRate(st);
      if (statusDue) st.statusDate = today;
    });
  }
  log(`OK: ${items.length} listing dicek, ${fresh.length} baru, ${ending.length} segera tutup.`);
}

// ---------- dry run: show what the filter accepts and rejects, send nothing ----------
async function dryRun() {
  const rate = await getRate(emptyState());
  let out = rateLine(rate) + "\n";
  const seen = new Set();
  for (const kw of config.keywords) {
    out += `\n===== ${kw} (terbaru) =====\n`;
    for (const it of await searchYahoo(kw)) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      const kind = it.auction ? `lelang ${it.bids} bid, tutup ${toWib(it.end)}` : "harga tetap";
      out += `${isTarget(it.name) ? "LOLOS  " : "DITOLAK"} ${rp(it.price, rate).padStart(13)}  [${kind}]  ${it.name}\n`;
    }
  }
  writeFileSync(join(DIR, "dryrun.txt"), out);
  console.log(out);
}

// ---------- main ----------
if (ARGS.has("--dry")) { await dryRun(); process.exit(0); }
if (!NTFY_TOPIC) {
  console.log("Topic ntfy belum diisi (secret NTFY_TOPIC di GitHub, atau ntfyTopic di local.json).");
  process.exit(process.env.GITHUB_EVENT_NAME === "schedule" ? 0 : 1);
}
if (ARGS.has("--test-phone")) {
  await notify({ title: `Tes notifikasi Yahoo ${NAME}`, message: "Kalau ini muncul di HP, notifikasi berfungsi.", url: SEARCH_PAGE, priority: 3, tags: ["tada"] });
  console.log(`Terkirim ke topic ntfy: ${NTFY_TOPIC}`);
  process.exit(0);
}

const loopMinutes = ON_ACTIONS || ARGS.has("--once") ? 0 : Number(local.loopMinutes || 0);
if (loopMinutes) {
  log(`Memantau Yahoo! Auctions (${NAME}) setiap ${loopMinutes} menit. Catatan bersama: ${REPO || "(lokal)"}`);
  for (;;) {
    try { await checkOnce(); } catch (e) { log(`ERROR: ${e.message}`); }
    await sleep(loopMinutes * 60000 + Math.random() * 30000);
  }
} else {
  const checks = Number(process.env.CHECKS || 1), gap = Number(process.env.INTERVAL_SEC || 180);
  for (let i = 0; i < checks; i++) {
    if (i > 0) await sleep(gap * 1000);
    try { await checkOnce(); } catch (e) { log(`ERROR: ${e.message}`); }
  }
}
