// Snap Count — one Cloudflare Worker that serves the app and fetches live league data.
// Paste this whole file into a new Cloudflare Worker and deploy. Free plan is fine.

import { chatRoute, groupmeSay, ChatRoom } from "./src/chat.js";
import { listenPage, showRoute, elUsage, elSetup, gemModels, gemChat, gemProbe } from "./src/show.js";
import { alertsRoute, tauntRoute, runMinute, hotGet, staticRoute, injuriesRoute, readInjuries, eachSubscriber, norm, alertNames } from "./src/alerts.js";
import { PROSPECTS } from "./src/prospects.js";
import { betsRoute } from "./src/bets.js";
import { offersRoute } from "./src/offers.js";
import { highlightsRoute } from "./src/highlights.js";
import { partyRoute, pollRoute } from "./src/party.js";
import { claimsRoute } from "./src/claims.js";
import { iqRoute } from "./src/iq.js";
import { picksRoute } from "./src/picks.js";
import { rulesRoute } from "./src/rules.js";
import { receiptsRoute } from "./src/receipts.js";
import { punishRoute } from "./src/punish.js";
import { autopilotRoute } from "./src/autopilot.js";
import { gameWeather } from "./src/weather.js";
import { upsetRoute, betInfoRoute, ttsRoute, marketRoute, pickemRoute, commRoute, syncRoute, transcribeRoute, espnRoute, mflRoute, scoresRoute, calendarRoute, coachRoute, hookPostRoute, espnLineupRoute, mflLoginRoute, mflLineupRoute, fleaLoginRoute, fleaLineupRoute, fleaMoveRoute } from "./src/more.js";

const HTML = __HTML__;

const FLEA_OK = new Set([
  "FetchUserLeagues", "FetchLeagueStandings", "FetchLeagueScoreboard", "FetchLeagueRosters",
  "FetchRoster", "FetchLeagueBoxscore", "FetchLeagueActivity", "FetchLeagueTransactions", "FetchPlayerListing", "FetchLeagueRules", "FetchTeamPicks", "FetchTrades", "FetchLeagueDraftBoard"
]);
const UA = { "User-Agent": "SnapCount/1.0 (fantasy dashboard)", "Accept": "application/json" };
const FANTASY_POS = new Set(["QB", "RB", "WR", "TE", "K", "DEF"]);

function json(data, status = 200, maxAge = 60) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + maxAge }
  });
}

// Fetch upstream with the edge cache, so many users don't hammer the league sites.
async function cached(ctx, key, ttl, produce) {
  const cache = caches.default;
  const req = new Request("https://snapcount.cache/" + key);
  const hit = await cache.match(req);
  if (hit) return hit;
  // A last good copy is kept for two days. If the league site hiccups (it happens on busy game nights),
  // people see that copy instead of an error.
  const staleReq = new Request("https://snapcount.cache/stale/" + key);
  let res;
  try { res = await produce(); } catch (e) { res = json({ error: "The league site didn’t answer." }, 502, 0); }
  if (res.status === 200) {
    const copy = new Response(res.clone().body, res);
    copy.headers.set("cache-control", "public, max-age=" + ttl);
    ctx.waitUntil(cache.put(req, copy));
    const keep = new Response(res.clone().body, res);
    keep.headers.set("cache-control", "public, max-age=172800");
    ctx.waitUntil(cache.put(staleReq, keep));
  } else if (res.status >= 400) {
    const old = await cache.match(staleReq);
    if (old) { const r2 = new Response(old.body, old); r2.headers.set("cache-control", "no-store"); r2.headers.set("x-sc-stale", "1"); return r2; }
  }
  return res;
}

async function upstream(url, ttl) {
  let r = await fetch(url, { headers: UA }).catch(() => null);
  // One quick retry: the league sites sometimes fail a single request and answer the next.
  if (!r || r.status === 404 || r.status >= 500) { await new Promise(f => setTimeout(f, 800)); r = await fetch(url, { headers: UA }).catch(() => null); }
  if (!r) return json({ error: "The league site didn’t answer." }, 502, 0);
  if (!r.ok) return json({ error: "The league site answered " + r.status + " for this request." }, r.status === 404 ? 404 : 502, 0);
  const body = await r.text();
  return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + ttl } });
}

// Sleeper's full player file is ~5 MB; slim it to what the app shows.
async function slimPlayers() {
  const r = await fetch("https://api.sleeper.app/v1/players/nfl", { headers: UA });
  if (!r.ok) return json({ error: "Sleeper player list unavailable (" + r.status + ")" }, 502, 0);
  const all = await r.json();
  const out = {};
  for (const id in all) {
    const p = all[id];
    const pos = p.position || (p.fantasy_positions || [])[0];
    if (!FANTASY_POS.has(pos)) continue;
    if (!p.active && !p.team && pos !== "DEF") continue;
    const name = p.full_name || [p.first_name, p.last_name].filter(Boolean).join(" ");
    // [6] = spot on his NFL team's depth chart (1 = starter) when listed at his own position; used by the handcuff finder.
    const dc = p.depth_chart_order && (!p.depth_chart_position || p.depth_chart_position === pos) ? Number(p.depth_chart_order) : null;
    // [7] = NFL seasons played before this one (0 = rookie), for Rookie watch.
    out[id] = [name, pos, p.team || "", p.injury_status || null, p.injury_body_part || null, p.espn_id ? String(p.espn_id) : null, dc, p.years_exp != null ? Number(p.years_exp) : null];
  }
  return json(out, 200, 21600);
}

// Every QB/RB/WR/TE Sleeper has ever listed with a birth date, retired players included: { sleeperId: [name, pos, birth year as a decimal] }.
// Look-alikes needs ages and positions for past seasons, and the slim player list above keeps only active players.
async function ageBook() {
  const r = await fetch("https://api.sleeper.app/v1/players/nfl", { headers: UA });
  if (!r.ok) return json({ error: "Sleeper player list unavailable (" + r.status + ")" }, 502, 0);
  const all = await r.json(), out = {};
  for (const id in all) {
    const p = all[id] || {}, pos = p.position || (p.fantasy_positions || [])[0];
    if (!["QB", "RB", "WR", "TE"].includes(pos)) continue;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(p.birth_date || "");
    if (!m || +m[1] < 1960) continue;
    const name = p.full_name || [p.first_name, p.last_name].filter(Boolean).join(" ");
    out[id] = [name, pos, Math.round((+m[1] + (+m[2] - 1) / 12 + (+m[3] - 1) / 365) * 100) / 100];
  }
  return json(out, 200, 86400);
}

function decode(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .trim();
}
function tag(block, name) {
  const m = block.match(new RegExp("<" + name + "[^>]*>([\\s\\S]*?)</" + name + ">"));
  return m ? decode(m[1]) : "";
}

const stripHtml = t => decode(String(t || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const nameKey = s => String(s || "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/[^a-z]/g, "");

// Player news from ESPN: its fantasy news feed for the player, plus ESPN headlines that mention him.
async function playerNews(name, espnId) {
  const items = [];
  let ok = false;
  if (espnId) {
    try {
      const r = await fetch("https://site.api.espn.com/apis/fantasy/v2/games/ffl/news/players?limit=20&playerId=" + encodeURIComponent(espnId), { headers: UA });
      if (r.ok) {
        ok = true;
        const d = await r.json();
        for (const f of d.feed || []) {
          const link = (f.links && f.links.web && f.links.web.href) || (f.links && f.links.mobile && f.links.mobile.href) || "";
          items.push({ title: stripHtml(f.headline), body: stripHtml(f.story || f.description).slice(0, 700), date: f.published || f.lastModified || "", link: /^https?:/.test(link) ? link : "", source: "ESPN Fantasy" });
        }
      }
    } catch (e) {}
  }
  try {
    const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=50", { headers: UA });
    if (r.ok) {
      ok = true;
      const key = nameKey(name), d = await r.json();
      for (const a of d.articles || []) {
        const hit = (a.categories || []).some(c => c.type === "athlete" && nameKey(c.description) === key) || nameKey(a.headline).includes(key);
        if (!hit) continue;
        const link = (a.links && a.links.web && a.links.web.href) || "";
        if (items.some(i => i.title === a.headline)) continue;
        items.push({ title: a.headline, body: a.description || "", date: a.published || "", link, source: "ESPN" });
      }
    }
  } catch (e) {}
  if (!ok) return json({ error: "ESPN news is unavailable right now. Try again in a minute." }, 502, 0);
  items.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  return json({ items: items.filter(i => i.title || i.body).slice(0, 15) }, 200, 600);
}

// Redraft trade values from FantasyCalc (built from real trades), keyed by Sleeper player id.
// Snap Count value: a blend of three independent views, so no single source's quirks drive a trade.
//  - Market: FantasyCalc, built from real trades in thousands of leagues like this one.
//  - Experts: DynastyProcess's feed of FantasyPros expert consensus rankings (dynasty only).
//  - Production: this season's points per game above a replacement starter at his position for
//    this league size, aged forward for dynasty.
// The other two are put on the market's scale by rank (the Nth best by experts gets the market's
// Nth best value), then blended. Row: [value, overallRank, posRank, trend30, name, pos, age, redraft,
// market, experts, production, ppg, games].
const nkey = s => String(s || "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, "").replace(/[^a-z]/g, "");
function csvRows(text) {
  const lines = text.split(/\r?\n/).filter(Boolean), head = lines.shift().split(",").map(h => h.replace(/"/g, ""));
  return lines.map(l => { const c = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, "").replace(/^"|"$/g, "")); const o = {}; head.forEach((h, i) => o[h] = c[i]); return o; });
}
function ageCurve(pos, age) {
  if (!age) return 1;
  const peak = { QB: 30, RB: 25, WR: 27, TE: 28 }[pos] || 27, drop = { QB: 0.04, RB: 0.12, WR: 0.07, TE: 0.07 }[pos] || 0.07;
  return age <= peak ? 1 + Math.min(0.15, (peak - age) * 0.03) : Math.max(0.3, 1 - (age - peak) * drop);
}
async function tradeValues(ppr, teams, qbs, dyn, realTeams, env) {
  const url = "https://api.fantasycalc.com/values/current?isDynasty=" + (dyn ? "true" : "false") + "&numQbs=" + qbs + "&numTeams=" + teams + "&ppr=" + ppr;
  const now = new Date(), season = now.getUTCMonth() < 2 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const fmtKey = ppr + "/" + (realTeams || teams) + "/" + qbs + "/" + (dyn ? 1 : 0);
  const day = d => new Date(Date.now() - d * 864e5).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const [inj, snap1, snap7] = await Promise.all([
    readInjuries().catch(() => ({})),
    env && env.SNAP ? env.SNAP.get("vsnap:" + fmtKey + ":" + day(1), "json").catch(() => null) : null,
    env && env.SNAP ? env.SNAP.get("vsnap:" + fmtKey + ":" + day(7), "json").catch(() => null) : null
  ]);
  const [r, dpText, stats] = await Promise.all([
    fetch(url, { headers: UA }),
    dyn ? fetch("https://raw.githubusercontent.com/dynastyprocess/data/master/files/values-players.csv", { headers: { "User-Agent": UA["User-Agent"] } }).then(x => x.ok ? x.text() : "").catch(() => "") : Promise.resolve(""),
    fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season, { headers: UA }).then(x => x.ok ? x.json() : {}).catch(() => ({}))
  ]);
  if (!r.ok) return json({ error: "FantasyCalc answered " + r.status }, 502, 0);
  // Recent role matters most: pull the last 4 weeks so a new starter (or a benched one) shows up now.
  const st = await fetch("https://api.sleeper.app/v1/state/nfl", { headers: UA }).then(x => x.ok ? x.json() : {}).catch(() => ({}));
  const lastWk = Math.max(0, (Number(st.week) || 0) - (st.season_type === "regular" ? 1 : 0));
  const recentWeeks = [];
  for (let w = lastWk; w >= 1 && recentWeeks.length < 4; w--) recentWeeks.push(w);
  const weekly = await Promise.all(recentWeeks.map(w => fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + w, { headers: UA }).then(x => x.ok ? x.json() : {}).catch(() => ({}))));
  const arr = await r.json();
  const rows = [], picks = [];
  for (const x of Array.isArray(arr) ? arr : []) {
    const p = x.player || {};
    const row = [Math.round(x.value || 0), x.overallRank || null, x.positionRank || null, Math.round(x.trend30Day || 0), p.name || "", p.position || "", p.maybeAge ? Math.round(p.maybeAge * 10) / 10 : null, Math.round(x.redraftValue || 0)];
    if (p.position === "PICK") { if (p.name) picks.push(["pick:" + p.name, row]); continue; }
    rows.push({ fc: p.id || null, row, sid: p.sleeperId, fid: p.fleaflickerId, pos: p.position, age: p.maybeAge, team: p.maybeTeam || null, key: nkey(p.name) + "|" + p.position, market: row[0], freq: x.maybeTradeFrequency || 0 });
  }
  if (!rows.length) return json({ error: "FantasyCalc returned no players" }, 502, 0);
  const scale = rows.map(x => x.market).sort((a, b) => b - a);
  const mapByRank = (list, getScore, setter) => {
    const xs = list.filter(x => getScore(x) != null).sort((a, b) => getScore(b) - getScore(a));
    xs.forEach((x, i) => setter(x, scale[Math.min(i, scale.length - 1)]));
  };
  // Experts
  let haveExperts = false;
  if (dpText) {
    const dp = {}; for (const o of csvRows(dpText)) { const v = Number(qbs === 2 ? o.value_2qb : o.value_1qb); if (o.player && v > 0) dp[nkey(o.player) + "|" + o.pos] = v; }
    rows.forEach(x => { x.dp = dp[x.key] != null ? dp[x.key] : null; });
    haveExperts = rows.some(x => x.dp != null);
    mapByRank(rows, x => x.dp, (x, v) => x.experts = v);
  }
  // Production: points per game over a replacement-level starter, for this league size and scoring.
  const col = ppr === "1" ? "pts_ppr" : ppr === "0.5" ? "pts_half_ppr" : "pts_std";
  const T = realTeams || teams, repRank = { QB: Math.round(T * (qbs === 2 ? 2 : 1.1)), RB: Math.round(T * 2.4), WR: Math.round(T * 3), TE: Math.round(T * 1.2) };
  const byPos = {};
  rows.forEach(x => {
    const s = (x.sid && stats[x.sid]) || null, gp = s ? (s.gp || s.gms_active || 0) : 0;
    x.gp = gp; x.ppg = gp ? (s[col] || 0) / gp : null;
    // Per-game catches and carries let the app price TE premium and per-carry scoring.
    x.rpg = gp ? Math.round((s.rec || 0) / gp * 10) / 10 : null; x.cpg = gp ? Math.round((s.rush_att || 0) / gp * 10) / 10 : null;
    x.tdpg = gp ? Math.round((s.pass_td || 0) / gp * 100) / 100 : null;
    // Last 4 weeks he actually played (counts only games with real snaps).
    const rec = weekly.map(wk => (x.sid && wk[x.sid]) || null).filter(w => w && (w.off_snp || 0) >= 5);
    if (rec.length >= 2 && x.ppg != null) { x.recent = rec.reduce((a, w) => a + (w[col] || 0), 0) / rec.length; x.ppg = 0.6 * x.recent + 0.4 * x.ppg; }
    if (x.ppg != null && gp >= 3 && repRank[x.pos]) (byPos[x.pos] = byPos[x.pos] || []).push(x.ppg);
  });
  const rep = {}; for (const pos in byPos) { const a = byPos[pos].sort((p, q) => q - p); rep[pos] = a[Math.min(repRank[pos], a.length - 1)] || 0; }
  rows.forEach(x => { if (x.ppg != null && x.gp >= 3 && rep[x.pos] != null) x.vorp = (x.ppg - rep[x.pos]) * (dyn ? (0.55 + 0.45 * ageCurve(x.pos, x.age ? x.age + 1 : null)) : 1); });
  mapByRank(rows, x => x.vorp != null ? x.vorp : null, (x, v) => x.production = v);
  // Blend: in-season production matters more for redraft.
  // Dynasty leans on the trade market (70%), like market-based calculators such as DTC; experts 20%, this season 10%.
  const W = dyn ? { market: 0.7, experts: 0.2, production: 0.1 } : { market: 0.6, experts: 0, production: 0.4 };
  // Today's injury report: a season-ending injury hurts a redraft value far more than a dynasty one.
  // The market often lags the news by a day or two, so this keeps values honest in the meantime.
  const seasonEnd = (i) => /injured reserve|season/i.test(i.status + " " + i.short + " " + i.long) && !(i.ret && new Date(i.ret) < new Date(new Date().getFullYear() + "-12-20"));
  rows.forEach(x => {
    const i = inj[nkey(x.row[4]) + "|" + x.pos] || inj[String(x.row[4] || "").toLowerCase().replace(/[^a-z]/g, "") + "|" + x.pos];
    if (!i || /^active$/i.test(String(i.status || "").trim()) || !i.status) return;
    const st = String(i.status || "");
    let f = 1, tag = st;
    if (seasonEnd(i)) { f = dyn ? 0.94 : 0.45; tag = /injured reserve/i.test(st) ? "IR" : st; }
    else if (/out/i.test(st)) f = dyn ? 0.99 : 0.94;
    else if (/doubtful/i.test(st)) f = dyn ? 1 : 0.97;
    x.injF = f; x.inj = tag + (i.part ? " (" + i.part + ")" : "");
  });
  const out = {};
  for (const x of rows) {
    let sum = W.market * x.market, w = W.market;
    if (x.experts != null && W.experts) { sum += W.experts * x.experts; w += W.experts; }
    if (x.production != null) { sum += W.production * x.production; w += W.production; }
    const row = x.row.slice();
    row[0] = Math.round(sum / w * (x.injF || 1));
    row.push(x.market, x.experts != null ? Math.round(x.experts) : null, x.production != null ? Math.round(x.production) : null, x.ppg != null ? Math.round(x.ppg * 10) / 10 : null, x.gp || 0, x.recent != null ? Math.round(x.recent * 10) / 10 : null, null, x.team, x.inj || null);
    row[23] = x.fc;
    row[19] = x.rpg != null ? x.rpg : null; row[20] = x.cpg != null ? x.cpg : null; row[21] = x.tdpg != null ? x.tdpg : null; row[22] = Math.round((x.freq || 0) * 10000) / 10000;
    if (x.sid) out[x.sid] = row;
    if (x.fid) out["f" + x.fid] = row;
  }
  // Re-rank on the blended value.
  const uniq = rows.map(x => out[x.sid] || out["f" + x.fid]).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => b[0] - a[0]);
  const pr = {}; uniq.forEach((row, i) => { row[1] = i + 1; pr[row[5]] = (pr[row[5]] || 0) + 1; row[2] = pr[row[5]]; });
  for (const [k, row] of picks) out[k] = row;
  smoothPicks(out);
  calibratePicks(out);
  calibrateQBs(out, realTeams || teams, qbs);
  rerank(out);
  // Day-over-day and week-over-week change, from the daily snapshots.
  if (snap1 || snap7) uniq.forEach(row => {
    const id = rows.find(x => (out[x.sid] || out["f" + x.fid]) === row); if (!id) return;
    const k = id.sid || "f" + id.fid;
    const sv = x => Array.isArray(x) ? x[0] : x;
    row[17] = snap1 && snap1[k] != null ? row[0] - sv(snap1[k]) : null;
    row[18] = snap7 && snap7[k] != null ? row[0] - sv(snap7[k]) : null;
  });
  return json({ source: "Snap Count value", asOf: new Date().toISOString(), fmt: fmtKey, hasDaily: !!(snap1 || snap7), blend: { market: "FantasyCalc", experts: haveExperts ? "FantasyPros consensus via DynastyProcess" : null, production: "Sleeper season stats" }, weights: W, ppr, teams, qbs, dynasty: !!dyn, values: out }, 200, 10800);
}

// IDP (defensive players): no public trade market exists, so values come from production —
// Sleeper's standard IDP scoring per game over a replacement starter, aged for dynasty — placed on the
// same scale as offense: the best defender is worth about what the ~60th best offensive asset is.
const IDP_GROUP = { DL: "DL", DE: "DL", DT: "DL", LB: "LB", ILB: "LB", OLB: "LB", DB: "DB", CB: "DB", S: "DB", SS: "DB", FS: "DB" };
async function idpValues(teams, dyn, scaleFrom) {
  const now = new Date(), season = now.getUTCMonth() < 2 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const [pl, st] = await Promise.all([
    fetch("https://api.sleeper.app/v1/players/nfl", { headers: UA }).then(x => x.json()),
    fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season, { headers: UA }).then(x => x.ok ? x.json() : {}).catch(() => ({}))
  ]);
  const rows = [];
  for (const id in st) {
    const p = pl[id], s = st[id]; if (!p) continue;
    const g = IDP_GROUP[p.position] || IDP_GROUP[(p.fantasy_positions || [])[0]]; if (!g) continue;
    const gp = s.gp || 0; if (gp < 3 || !s.pts_idp) continue;
    rows.push({ id, name: p.full_name || "", g, pos: p.position, team: p.team || "", age: p.age || null, ppg: s.pts_idp / gp, gp });
  }
  const rep = {}, T = teams;
  for (const g of ["DL", "LB", "DB"]) { const a = rows.filter(r => r.g === g).map(r => r.ppg).sort((x, y) => y - x); rep[g] = a[Math.min(a.length - 1, Math.round(T * (g === "DB" ? 3 : 2.5)))] || 0; }
  const peak = { DL: 27, LB: 26, DB: 26 };
  rows.forEach(r => { const af = !dyn || !r.age ? 1 : r.age <= peak[r.g] ? 1 + Math.min(0.12, (peak[r.g] - r.age) * 0.03) : Math.max(0.35, 1 - (r.age - peak[r.g]) * 0.09); r.vorp = Math.max(0, r.ppg - rep[r.g]) * af; });
  rows.sort((a, b) => b.vorp - a.vorp);
  const out = {};
  rows.forEach((r, i) => {
    const v = r.vorp > 0 ? Math.round(scaleFrom[Math.min(scaleFrom.length - 1, 60 + Math.round(i * 2.2))] || 0) : Math.round(80 * Math.max(0, r.ppg / Math.max(1, rep[r.g])));
    out[r.id] = [v, null, null, 0, r.name, r.g, r.age, v, null, null, v, Math.round(r.ppg * 10) / 10, r.gp, null, null, r.team, null];
  });
  const pr = {}; Object.values(out).sort((a, b) => b[0] - a[0]).forEach((row, i) => { row[1] = i + 1; pr[row[5]] = (pr[row[5]] || 0) + 1; row[2] = pr[row[5]]; });
  return json({ values: out, season, note: "IDP values are production-based estimates." }, 200, 10800);
}

// Snap Count pick values. FantasyCalc's pick prices are the base, with three fixes:
// 1) a pick with no projected slot is worth the average of its Early/Mid/Late prices (the market's plain price runs low);
// 2) later years blend the market (thin: few trades that far out) half-and-half with a steady 15%-a-year discount
//    from the nearest year with full prices, so far-out picks don't fall off a cliff on thin trading;
// 3) later years get Early/Mid/Late too, with the gap between them shrinking each year out, since a pick's slot
//    gets harder to predict the further away the draft is.
function smoothPicks(out) {
  const R = ["1st", "2nd", "3rd", "4th", "5th"], T = ["Early", "Mid", "Late"];
  const years = [...new Set(Object.keys(out).filter(k => k.startsWith("pick:")).map(k => +k.slice(5, 9)))].sort();
  if (!years.length) return;
  const get = k => out[k] && out[k][0], mk = (base, v) => { const r = base.slice(); r[0] = r[7] = Math.round(v); return r; };
  const baseY = years.find(y => T.every(t => get("pick:" + y + " 1st (" + t + ")"))) || years[0];
  for (const rd of R) {
    const tiers = T.map(t => get("pick:" + baseY + " " + rd + " (" + t + ")"));
    const avg = tiers.every(Boolean) ? tiers.reduce((a, b) => a + b, 0) / 3 : get("pick:" + baseY + " " + rd);
    if (!avg) continue;
    const plainK = "pick:" + baseY + " " + rd; if (out[plainK] && tiers.every(Boolean)) out[plainK] = mk(out[plainK], avg);
    for (const y of years) {
      if (y <= baseY) continue;
      const n = y - baseY, k = "pick:" + y + " " + rd, row = out[k]; if (!row) continue;
      const model = avg * Math.pow(0.85, n), v = 0.5 * (row[0] || model) + 0.5 * model;
      out[k] = mk(row, v);
      if (tiers.every(Boolean)) T.forEach((t, i) => { const spread = (tiers[i] / avg - 1) * Math.pow(0.6, n); out[k + " (" + t + ")"] = mk(row, v * (1 + spread)); });
    }
  }
}

// Calibration to DTC (checked against DTC's calculator on Nov 12, 2026, 16-team superflex): player values
// line up within a few percent, but DTC prices the coming draft's picks very differently: 1sts much higher,
// 2nds higher, 3rds and 4ths much lower. Later years already match after smoothing, so only the nearest draft moves.
const PICK_CAL = { "1st (Early)": 1.4, "1st (Mid)": 1.53, "1st (Late)": 1.38, "1st": 1.5, "2nd": 1.25, "3rd": 0.45, "4th": 0.4, "5th": 0.4 };
function calibratePicks(out) {
  const years = [...new Set(Object.keys(out).filter(k => k.startsWith("pick:")).map(k => +k.slice(5, 9)))].sort();
  if (!years.length) return;
  const y = years[0];
  for (const k of Object.keys(out)) {
    if (!k.startsWith("pick:" + y + " ")) continue;
    const label = k.slice(10), f = PICK_CAL[label] || PICK_CAL[label.replace(/ \((Early|Mid|Late)\)$/, "")];
    if (!f) continue;
    const r = out[k].slice(); r[0] = r[7] = Math.round(r[0] * f); out[k] = r;
  }
  // A pick a year further out is never worth more than the same pick a year sooner (at least 10% less).
  for (let i = 1; i < years.length; i++) for (const k of Object.keys(out)) {
    if (!k.startsWith("pick:" + years[i] + " ")) continue;
    const prev = out["pick:" + years[i - 1] + k.slice(9)];
    if (prev && out[k][0] > prev[0] * 0.9) { const r = out[k].slice(); r[0] = r[7] = Math.round(prev[0] * 0.9); out[k] = r; }
  }
}
// Overall and position ranks follow the final values (calibration can swap neighbors).
function rerank(out) {
  const rows = [...new Set(Object.keys(out).filter(k => !k.startsWith("pick:")).map(k => out[k]))].filter(r => Array.isArray(r)).sort((a, b) => (b[0] || 0) - (a[0] || 0));
  const pos = {}, copy = new Map();
  rows.forEach((r, i) => { const n = r.slice(); n[1] = i + 1; pos[r[5]] = (pos[r[5]] || 0) + 1; n[2] = pos[r[5]]; copy.set(r, n); });
  for (const k in out) if (copy.has(out[k])) out[k] = copy.get(out[k]);
}

// Quarterback calibration to DTC (checked Nov 12, 2026 against 12 QBs in 16-team superflex, plus 12-team
// superflex and 12-team 1QB). The app later multiplies every QB by the plain superflex bump (qbPrem below),
// so these factors are the extra on top of it, by QB rank:
//  - superflex: starting-caliber QBs (top ~1.45 x teams) run ~1.65x in DTC; the very top few less so in
//    smaller leagues (1.13x at 12 teams, ~1.55x at 16); backups beyond the starter line drift to ~0.95x.
//  - 1QB: the elite few are worth less than the market says (~0.78x), mid starters about the same.
function calibrateQBs(out, t, q) {
  const rows = [...new Set(Object.keys(out).filter(k => !k.startsWith("pick:") && out[k][5] === "QB").map(k => out[k]))].sort((a, b) => b[0] - a[0]);
  const line = Math.round(t * 1.45), topF = Math.max(1, 1.13 + 0.11 * (t - 12)), mid = 1.65;
  const fresh = new Map();
  rows.forEach((r, i) => {
    const rank = i + 1; let f;
    if (q === 2) {
      if (rank <= 3) f = topF; else if (rank <= 6) f = topF + (mid - topF) * (rank - 3) / 3;
      else if (rank <= line) f = mid; else if (rank <= line + 4) f = mid + (0.95 - mid) * (rank - line) / 4; else f = 0.95;
    } else f = rank <= 3 ? 0.78 : rank <= 10 ? 0.9 : 1.05;
    const n = r.slice(); [0, 7, 8, 9, 10].forEach(j => { if (n[j] != null) n[j] = Math.round(n[j] * f); }); fresh.set(r, n);
  });
  for (const k in out) if (fresh.has(out[k])) out[k] = fresh.get(out[k]);
}

// Daily check, 9:17 AM ET: try every outside service the app depends on, plus storage and AI, and
// alert the owner (whoever gets alerts for Fleaflicker league 183120, team 1245245) only if something failed.
// The last result is kept at "health:last" and shown on the owner's usage page.
const OWNER = { p: "flea", lid: "183120", team: "1245245" };
async function healthCheck(env) {
  const t0 = Date.now(), res = [];
  // Every check runs at the same time with a 15-second cap, so one slow service can't hold up the rest.
  const jobs = [];
  const check = (name, fn, cap) => { const job = run(name, fn, cap || 15000); jobs.push(job); return job; };
  const run = async (name, fn, cap) => { const s = Date.now(); try { const note = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error("timed out after " + cap / 1000 + " s")), cap))]); res.push({ name, ok: true, ms: Date.now() - s, note: note || "" }); } catch (e) { res.push({ name, ok: false, ms: Date.now() - s, note: String(e && e.message || e).slice(0, 160) }); } };
  const getJ = async (u, h) => { const r = await fetch(u, { headers: h || UA }); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); };
  check("Trade values", async () => { const j = await tradeValues("0.5", 14, 2, true, 16, env).then(r => r.json()); const n = Object.keys(j.values || {}).length; if (n < 300) throw new Error("only " + n + " values"); if (!j.values["pick:" + (new Date().getUTCFullYear() + 1) + " 1st"] && !Object.keys(j.values).some(k => k.startsWith("pick:"))) throw new Error("no draft picks"); return n + " values"; });
  check("Fleaflicker", async () => { const j = await getJ("https://www.fleaflicker.com/api/FetchLeagueStandings?sport=NFL&league_id=" + OWNER.lid); if (!(j.divisions || []).length) throw new Error("no standings"); });
  check("Sleeper", async () => { const j = await getJ("https://api.sleeper.app/v1/state/nfl"); if (!j.week && j.week !== 0) throw new Error("no week"); });
  check("ESPN scores", async () => { const j = await getJ("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"); if (!(j.events || []).length) throw new Error("no games"); });
  check("FantasyCalc trades", async () => { const j = await getJ("https://api.fantasycalc.com/values/current?isDynasty=true&numQbs=2&numTeams=12&ppr=1"); if (!Array.isArray(j) || j.length < 100) throw new Error("short list"); });
  check("Expert rankings", async () => { const r = await fetch("https://raw.githubusercontent.com/dynastyprocess/data/master/files/values-players.csv", { headers: UA }); if (!r.ok) throw new Error("HTTP " + r.status); });
  // Coach and briefings ask Gemini first; Cloudflare's own AI is the backup (its free allowance resets 7 PM ET).
  const gemP = env.GEMINI_KEY ? gemProbe(env).catch(e => ({ models: { text: [] }, results: [], err: e })) : null;
  check("AI coach", async () => {
    let cfErr = null;
    if (env.AI) { try { const r = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 3 }); const t = r && (r.response ?? (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content)); if (!t) cfErr = "empty answer"; } catch (e) { cfErr = String(e.message || e); } }
    const g = gemP ? await gemP : null, gOk = g && g.results.find(r => r.ok);
    if (gOk) return "Gemini (" + gOk.model.replace("gemini-", "") + ")" + (cfErr ? " · Cloudflare backup: " + (/4006/.test(cfErr) ? "used up until 7 PM ET" : cfErr.slice(0, 60)) : " · Cloudflare backup OK");
    if (!cfErr && env.AI) return g ? "Cloudflare (Gemini not answering)" : "";
    throw new Error((g ? "Gemini not answering · " : "") + (cfErr || "no AI binding"));
  }, 22000);
  // Tests exactly what the show does (speak a word with a show voice); costs a tiny fraction of a cent.
  check("Show voices (Deepgram)", async () => {
    if (!env.DEEPGRAM_KEY) throw new Error("no DEEPGRAM_KEY secret found");
    const key = String(env.DEEPGRAM_KEY).trim();
    const r = await fetch("https://api.deepgram.com/v2/speak?model=flux-cole-en&expressivity=2&speed=1.15", { method: "POST", headers: { Authorization: "Token " + key, "Content-Type": "application/json" }, body: JSON.stringify({ text: "Okay." }) });
    if (!r.ok) { const t = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 120); throw new Error("Deepgram said HTTP " + r.status + (r.status === 401 ? " (key not accepted)" : r.status === 402 || r.status === 403 ? " (key lacks permission or credit)" : "") + (t ? ": " + t : "")); }
  });
  if (env.GEMINI_KEY) await check("Show (Gemini)", async () => {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": String(env.GEMINI_KEY).trim() } });
    if (!r.ok) throw new Error("Gemini said HTTP " + r.status + (r.status === 400 || r.status === 403 ? " (key not accepted)" : ""));
    const p = await gemP; if (p.err) throw p.err;
    if (!p.models.text.length) throw new Error("key works, but no Gemini writing models are available to it");
    const line = p.results.map(r => r.model.replace("gemini-", "") + ": " + (r.ok ? "OK " + (r.ms / 1000).toFixed(1) + "s" : r.note)).join(" · ");
    if (!p.results.some(r => r.ok)) throw new Error(line);
    return line;
  }, 22000);
  if (env.ELEVENLABS_KEY) await check("Show voices (ElevenLabs)", async () => {
    const u = await elUsage(env), set = await elSetup(env);
    return (set.names || []).join(" & ") + " on " + set.model + " · " + (u.used || 0).toLocaleString() + " of " + (u.limit || 0).toLocaleString() + " characters used this month" + (u.resets ? " · resets " + new Date(u.resets * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" }) : "");
  });
  await Promise.all(jobs);
  const ORDER = ["Trade values", "Fleaflicker", "Sleeper", "ESPN scores", "FantasyCalc trades", "Expert rankings", "AI coach", "Show voices (Deepgram)", "Show (Gemini)", "Show voices (ElevenLabs)"];
  res.sort((x, y) => ORDER.indexOf(x.name) - ORDER.indexOf(y.name));
  if (env.ODDS_API_KEY) check("Live betting prices", async () => {
    // Listing sports is free on The Odds API, and its reply says how many credits are left this month.
    const r = await fetch("https://api.the-odds-api.com/v4/sports?apiKey=" + encodeURIComponent(env.ODDS_API_KEY));
    if (!r.ok) throw new Error("The Odds API answered " + r.status + (r.status === 401 ? " (check the key)" : ""));
    const left = r.headers.get("x-requests-remaining"), used = r.headers.get("x-requests-used");
    return (left != null ? left + " credits left this month" : "OK") + (used != null ? " · " + used + " used" : "");
  });
  await check("Storage", async () => { if (!env.SNAP) throw new Error("no storage"); await env.SNAP.put("health:last", JSON.stringify({ at: t0, res })); const back = await env.SNAP.get("health:last", "json"); if (!back || back.at !== t0) throw new Error("write did not read back (daily limit?)"); });
  const bad = res.filter(r => !r.ok);
  try { await env.SNAP.put("health:last", JSON.stringify({ at: t0, res })); } catch (e) {}
  if (!bad.length) return res;
  const day = new Date(t0).toISOString().slice(0, 10);
  await eachSubscriber(env, rec => {
    const mine = (rec.lineups || []).some(l => l.p === OWNER.p && String(l.id) === OWNER.lid && String(l.t || "") === OWNER.team);
    return mine ? [{ id: "health:" + day, title: "Snap Count check: " + bad.length + " problem" + (bad.length > 1 ? "s" : ""), body: bad.map(b => b.name + ": " + b.note).join(" · "), tag: "health" }] : null;
  }).catch(() => {});
  return res;
}

// Trade market alerts: when a leaguemate posts or changes who they're shopping, tell everyone else in that
// league who has alerts on. Deal fits come first: the post offers a position you're shopping for, or wants a
// position where you have bench depth. Only new or changed posts send anything.
async function notifyMarket(env, p, lid, before, key) {
  const after = (await env.SNAP.get(key, "json")) || {};
  const changed = Object.values(after).filter(x => { const b = before[x.team]; return !b || JSON.stringify(b.give.map(g => g.id).sort()) !== JSON.stringify(x.give.map(g => g.id).sort()) || JSON.stringify(b.want) !== JSON.stringify(x.want); });
  if (!changed.length) return 0;
  const post = changed[0];
  const offerPos = new Set(post.give.map(g => g.pos));
  const list = (a) => a.length < 3 ? a.join(" and ") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];
  const giveTxt = list(post.give.slice(0, 3).map(g => g.name)) + (post.give.length > 3 ? " and more" : "");
  const wantTxt = (post.want || []).map(w => w === "PICK" ? "picks" : w).join(", ");
  groupmeSay(env, p, lid, "📣 Trade market: " + post.name + " is shopping " + giveTxt + ". " + (wantTxt ? "Wants " + wantTxt + "." : "Open to offers.") + (post.note ? " “" + post.note.slice(0, 140) + "”" : "")).catch(() => {});
  return eachSubscriber(env, rec => {
    if (rec.prefs && rec.prefs.league === false) return null;
    const lu = (rec.lineups || []).find(l => l.p === p && String(l.id) === String(lid));
    if (!lu || String(lu.t || "") === String(post.team)) return null;
    const mine = after[lu.t];
    const bench = {}; (lu.b || []).forEach(k => { const pos = k.split("|")[1]; if (pos) bench[pos] = (bench[pos] || 0) + 1; });
    const wantsMine = (mine && mine.want || []).filter(w => offerPos.has(w));
    const depth = (post.want || []).filter(w => bench[w] >= 2);
    const why = wantsMine.length ? "You're shopping for " + wantsMine.join("/") + " and this is on the table." : depth.length ? "They want " + depth.join("/") + ", where you have bench depth." : "";
    return [{ id: "mkt:" + p + ":" + lid + ":" + post.team + ":" + post.at, title: (why ? "Trade fit: " : "Trade market: ") + post.name + " is shopping " + giveTxt, body: (why ? why + " " : "") + (depth.length && !wantsMine.length ? "" : wantTxt ? "Wants " + wantTxt + "." : "Open to offers.") + (post.note ? " “" + post.note.slice(0, 90) + "”" : ""), tag: "market", url: "/?go=trade" }];
  });
}

// Breaking player news, the RotoBaller-style feed: RotoWire's free NFL player-news RSS (a blurb plus fantasy
// analysis for each player update, usually within minutes), checked every 2 minutes. New items go into a
// Durable Object log (no KV writes) and anyone with that player on a roster gets a push right away.
// RotoWire allows its feeds on personal sites; commercial use needs their permission (see ROADMAP).
const decodeXml = s => String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/\s+/g, " ").trim();
async function readRotowire() {
  const r = await fetch("https://www.rotowire.com/rss/news.php?sport=NFL", { headers: { "User-Agent": "Mozilla/5.0 (SnapCount fantasy dashboard)", Accept: "application/rss+xml, application/xml, text/xml" } });
  if (!r.ok) throw new Error("RotoWire answered " + r.status);
  const xml = await r.text(), out = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const g = tag => decodeXml((m[1].match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">")) || [])[1]);
    const title = g("title"), link = g("link"), guid = g("guid") || link || title, at = Date.parse(g("pubDate")) || Date.now();
    if (!title) continue;
    const c = title.indexOf(":"), player = c > 0 && c < 40 ? title.slice(0, c).trim() : "";
    out.push({ id: "rw" + guid.replace(/[^A-Za-z0-9]/g, "").slice(-40), at, src: "RotoWire", player, title: c > 0 && c < 40 ? title.slice(c + 1).trim() : title, body: g("description").slice(0, 700), link });
  }
  return out;
}
async function runPlayerNews(env) {
  if (!env.CHAT || !env.SNAP) return { skipped: "no storage" };
  let items; try { items = await readRotowire(); } catch (e) { return { error: e.message }; }
  // One Durable Object request per check (it was one per news item: ~36,000 a day).
  const log = env.CHAT.get(env.CHAT.idFromName("news:feed"));
  const r = await (await log.fetch("https://chat/addMany", { method: "POST", body: JSON.stringify(items.sort((a, b) => a.at - b.at)) })).json();
  const fresh = r.fresh || [], had = r.had || 0;
  // First run only fills the log; alerts start with the next new item.
  if (!had || !fresh.length) return { items: items.length, fresh: fresh.length, baseline: !had };
  const sent = await eachSubscriber(env, rec => {
    if (rec.prefs && rec.prefs.news === false) return [];
    const mine = new Set(alertNames(rec).map(n => n.split("|")[0]));
    return fresh.filter(it => it.player && mine.has(norm(it.player))).slice(0, 4).map(it => ({ id: "pn:" + it.id, title: "⚡ " + it.player + ": " + it.title, body: it.body.slice(0, 220), url: it.link }));
  });
  return { items: items.length, fresh: fresh.length, sent };
}

// One player's story: daily market price over the season (FantasyCalc), Snap Count's own daily values
// (our snapshots), and his most recent real trades with what he was worth in each.
async function playerHistory(env, fc, fmt, sid, dyn, qbs, teams, ppr) {
  const q = "?isDynasty=" + (dyn ? "true" : "false") + "&numQbs=" + qbs + "&numTeams=" + teams + "&ppr=" + ppr;
  const fcData = fc ? await fetch("https://api.fantasycalc.com/trades/implied/" + fc + q, { headers: UA }).then(r => r.ok ? r.json() : {}).catch(() => ({})) : {};
  const md = s => { const [m, d, y] = String(s).split("/"); return y + "-" + m + "-" + d; };
  const market = (fcData.historicalValues || []).map(h => [md(h.date), h.value]).filter(x => x[0] >= new Date(Date.now() - 200 * 864e5).toISOString().slice(0, 10));
  const trades = (fcData.impliedValues || []).slice().sort((a, b) => md(b.date) < md(a.date) ? -1 : 1).slice(0, 12)
    .map(t => ({ date: md(t.date), value: t.value, a: String(t.side1 || "").replace(/<br>/g, " "), b: String(t.side2 || "").replace(/<br>/g, " ") }));
  const ours = [];
  if (env.SNAP && sid && /^[\d./]+$/.test(fmt)) {
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.now() - i * 864e5).toLocaleDateString("en-CA", { timeZone: "America/New_York" }));
    const got = await Promise.all(days.map(d => env.SNAP.get("vsnap:" + fmt + ":" + d, "json").catch(() => null)));
    got.forEach((snap, i) => { const x = snap && snap[sid]; if (x != null) ours.push([days[i], Array.isArray(x) ? x[0] : x]); });
    ours.reverse();
  }
  return json({ market, ours, trades }, 200, 21600);
}

// How right were the values? Take a saved daily snapshot from at least a week ago and check
// (1) whether players valued higher went on to score more in the NFL weeks since, against the simple
//     guess of "same points per game as before", and
// (2) where Snap Count disagreed with the trade market by 10% or more, whether the price then moved our way.
function spearman(xs, ys) {
  const rk = a => { const idx = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]), r = new Array(a.length); idx.forEach(([, i], j) => r[i] = j); return r; };
  const n = xs.length; if (n < 5) return null; const rx = rk(xs), ry = rk(ys); let d = 0; for (let i = 0; i < n; i++) d += (rx[i] - ry[i]) ** 2; return 1 - 6 * d / (n * (n * n - 1));
}
async function accuracy(env, fmt) {
  const st = await fetch("https://api.sleeper.app/v1/state/nfl", { headers: UA }).then(r => r.json());
  const season = st.league_season || st.season, start = new Date((st.season_start_date || season + "-09-09") + "T12:00:00Z");
  const lastDone = st.season_type === "regular" ? (Number(st.week) || 1) - 1 : 18;
  // Snapshots from 7 to 45 days ago; use the oldest one that has finished NFL weeks after it.
  const days = Array.from({ length: 39 }, (_, i) => new Date(Date.now() - (45 - i) * 864e5).toLocaleDateString("en-CA", { timeZone: "America/New_York" }));
  let snapDay = null, snap = null;
  for (const d of days) { const x = await env.SNAP.get("vsnap:" + fmt + ":" + d, "json").catch(() => null); if (x) { snapDay = d; snap = x; break; } }
  if (!snap) return json({ ready: false, reason: "no-snapshot", fmt }, 200, 3600);
  const weekOf = d => Math.floor((new Date(d + "T12:00:00Z") - start) / (7 * 864e5)) + 1;
  const firstAfter = weekOf(snapDay) + 1, after = []; for (let w = firstAfter; w <= lastDone; w++) after.push(w);
  if (!after.length) return json({ ready: false, reason: "no-weeks", since: snapDay, firstAfter, fmt }, 200, 3600);
  const ppr = fmt.split("/")[0], col = ppr === "1" ? "pts_ppr" : ppr === "0.5" ? "pts_half_ppr" : "pts_std";
  const [seasonSt, ...weekly] = await Promise.all([fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season, { headers: UA }).then(r => r.json())].concat(after.map(w => fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + w, { headers: UA }).then(r => r.json()).catch(() => ({})))));
  const pl = await fetch("https://api.sleeper.app/v1/players/nfl", { headers: UA }).then(r => r.json()).catch(() => ({}));
  const res = {}, groups = { QB: 32, RB: 48, WR: 60, TE: 24 };
  for (const pos of Object.keys(groups)) {
    const rows = Object.keys(snap).filter(k => pl[k] && pl[k].position === pos).map(k => {
      const v = Array.isArray(snap[k]) ? snap[k][0] : snap[k];
      let pa = 0, ga = 0; weekly.forEach(wk => { const s = wk[k]; if (s && (s.off_snp || 0) >= 5) { pa += s[col] || 0; ga++; } });
      const s = seasonSt[k] || {}, gT = s.gp || 0, before = gT - ga >= 2 ? ((s[col] || 0) - pa) / (gT - ga) : null;
      return { k, v, after: ga ? pa / ga : null, before };
    }).sort((a, b) => b.v - a.v).slice(0, groups[pos]).filter(r => r.after != null && r.before != null);
    res[pos] = { n: rows.length, ours: spearman(rows.map(r => r.v), rows.map(r => r.after)), naive: spearman(rows.map(r => r.before), rows.map(r => r.after)) };
  }
  // Market test (snapshots saved with the market price, from mid-November 2026 on).
  let market = null;
  const withMkt = Object.keys(snap).filter(k => Array.isArray(snap[k]) && snap[k][1]);
  if (withMkt.length) {
    const [p2, t2, q2, d2] = fmt.split("/"), t = Number(t2), cur = await tradeValues(p2, t <= 11 ? 10 : t <= 13 ? 12 : 14, Number(q2), d2 === "1", t, env).then(r => r.json()).catch(() => ({ values: {} }));
    let calls = 0, right = 0;
    withMkt.forEach(k => { const [ours, mk] = snap[k], now = cur.values && cur.values[k] && cur.values[k][8]; if (!now || mk < 800) return; const lean = (ours - mk) / mk; if (Math.abs(lean) < 0.1) return; const moved = now - mk; if (Math.abs(moved) < mk * 0.02) return; calls++; if (Math.sign(moved) === Math.sign(lean)) right++; });
    market = { calls, right };
  }
  return json({ ready: true, since: snapDay, weeks: after, fmt, production: res, market }, 200, 43200);
}

async function headlines() {
  const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=50", { headers: UA });
  if (!r.ok) return json({ error: "ESPN headlines unavailable (" + r.status + ")" }, 502, 0);
  const d = await r.json();
  const items = (d.articles || []).map(a => ({
    title: a.headline,
    desc: a.description || "",
    link: (a.links && a.links.web && a.links.web.href) || "",
    date: a.published,
    athletes: (a.categories || []).filter(c => c.type === "athlete").map(c => c.description),
    img: ((a.images || []).find(i => i.url) || {}).url || ""
  })).filter(a => a.title && /^https?:\/\//.test(a.link));
  return json({ items }, 200, 600);
}

// Every NFL game this week: teams, score, quarter/clock or kickoff time.
// Every FBS college football team, for the "favorite team" picker.
async function cfbTeams() {
  const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/college-football/teams?groups=80&limit=300", { headers: UA });
  if (!r.ok) return json({ error: "College teams unavailable (" + r.status + ")" }, 502, 0);
  const d = await r.json();
  const teams = (((d.sports || [])[0] || {}).leagues || [])[0];
  const list = ((teams && teams.teams) || []).map(x => x.team || {}).filter(t => t.id).map(t => ({ id: t.id, name: t.displayName || t.name, short: t.shortDisplayName || t.location || t.name, abbr: t.abbreviation || "", color: t.color ? "#" + t.color : "", alt: t.alternateColor ? "#" + t.alternateColor : "", logo: ((t.logos || [])[0] || {}).href || "" }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return json({ teams: list }, 200, 86400);
}

async function scoreboard(week) {
  const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard" + (week ? "?seasontype=2&week=" + week : ""), { headers: UA });
  if (!r.ok) return json({ error: "NFL scoreboard unavailable (" + r.status + ")" }, 502, 0);
  const d = await r.json();
  const games = (d.events || []).map(e => {
    const c = (e.competitions || [])[0] || {};
    const side = k => (c.competitors || []).find(x => x.homeAway === k) || {};
    const st = (c.status || e.status || {}).type || {};
    const odds = (c.odds || [])[0] || {}, w = e.weather || c.weather || null;
    return {
      away: (side("away").team || {}).abbreviation, home: (side("home").team || {}).abbreviation,
      awayLogo: (side("away").team || {}).logo || "", homeLogo: (side("home").team || {}).logo || "",
      awayName: (side("away").team || {}).shortDisplayName || "", homeName: (side("home").team || {}).shortDisplayName || "",
      awayScore: side("away").score || "0", homeScore: side("home").score || "0",
      state: st.state || "pre", detail: st.shortDetail || st.detail || "",
      ou: odds.overUnder != null ? Number(odds.overUnder) : null, line: odds.details || "",
      temp: w && w.temperature != null ? w.temperature : null, sky: (w && w.displayValue) || "",
      indoor: !!(c.venue && c.venue.indoor), neutral: !!c.neutralSite, date: c.date || e.date || "",
      tv: ((c.broadcasts || []).flatMap(b => b.names || [])[0]) || (((c.geoBroadcasts || [])[0] || {}).media || {}).shortName || ""
    };
  }).filter(g => g.away && g.home);
  return json({ games, week: (d.week || {}).number || null }, 200, 30);
}

// Season fantasy points for every player: [ppr, half, std, games played].
async function seasonStats(season) {
  const r = await fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season, { headers: UA });
  if (!r.ok) return json({ error: "Season stats unavailable (" + r.status + ")" }, 502, 0);
  const all = await r.json();
  const out = {};
  for (const id in all) {
    const s = all[id] || {};
    if (!s.pts_ppr && !s.pts_std) continue;
    out[id] = [s.pts_ppr || 0, s.pts_half_ppr || 0, s.pts_std || 0, s.gp || s.gms_active || 0];
  }
  return json(out, 200, 1800);
}

// One season's totals for the player card's Career section: { sleeperId: [ppr, half, std, games, finish ppr, finish half,
//   finish std, passYd, passTd, int, rushAtt, rushYd, rushTd, rec, targets, recYd, recTd, fgm, fga] }. Finish = Sleeper's
//   season-long position rank by total points. Only players with a position rank (offense and kickers), ~900 a season.
async function careerSeason(season, ttl) {
  const r = await fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season, { headers: UA });
  if (!r.ok) return json({ error: "Season stats unavailable (" + r.status + ")" }, 502, 0);
  const all = await r.json(), out = {};
  const n = v => { v = Number(v) || 0; return v % 1 ? Math.round(v * 10) / 10 : v; };
  for (const id in all) {
    const s = all[id] || {};
    if (!(s.gp > 0) || !s.pos_rank_ppr || !(s.pts_ppr > 0) || id.startsWith("TEAM_")) continue;
    out[id] = [n(s.pts_ppr), n(s.pts_half_ppr ?? s.pts_ppr), n(s.pts_std ?? s.pts_ppr), n(s.gp), s.pos_rank_ppr || 0, s.pos_rank_half_ppr || s.pos_rank_ppr || 0, s.pos_rank_std || s.pos_rank_ppr || 0,
      n(s.pass_yd), n(s.pass_td), n(s.pass_int), n(s.rush_att), n(s.rush_yd), n(s.rush_td), n(s.rec), n(s.rec_tgt), n(s.rec_yd), n(s.rec_td), n(s.fgm), n(s.fga),
      n(s.rush_rz_att), n(s.rec_rz_tgt), n(s.pass_att)]; // [19] red-zone carries, [20] red-zone targets, [21] pass attempts (Touchdown luck)
  }
  return json(out, 200, ttl);
}

// One week of box scores for every offensive player, kicker and defense: { season, week, players: { sleeperId: [
//   ppr, half, std, played, snap%, targets, rec, recYd, recTd, rushAtt, rushYd, rushTd, cmp, att, passYd, passTd, int, rank ppr, rank half, rank std,
//   team offensive snaps ] } }. Everyone on one NFL team shares the same team snap count that week, so [20] tells which team he played for
//   (With and without uses it to find the games a player's teammates missed, even for players traded mid-season).
async function weekStats(season, week) {
  const r = await fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + week, { headers: UA });
  if (!r.ok) return json({ error: "Stats unavailable for week " + week + " (" + r.status + ")" }, 502, 0);
  const all = await r.json(), out = {};
  const n = v => Math.round((Number(v) || 0) * 100) / 100, rk = v => v && v < 999 ? v : null;
  for (const id in all) {
    const s = all[id] || {};
    if (s.pts_ppr == null && !s.off_snp) continue;
    const played = s.gp || s.off_snp ? 1 : 0;
    out[id] = [n(s.pts_ppr), n(s.pts_half_ppr ?? s.pts_ppr), n(s.pts_std ?? s.pts_ppr), played,
      s.tm_off_snp && s.off_snp ? Math.round(s.off_snp / s.tm_off_snp * 100) : null,
      s.rec_tgt || 0, s.rec || 0, s.rec_yd || 0, s.rec_td || 0, s.rush_att || 0, s.rush_yd || 0, s.rush_td || 0,
      s.pass_cmp || 0, s.pass_att || 0, s.pass_yd || 0, s.pass_td || 0, s.pass_int || 0,
      rk(s.pos_rank_ppr), rk(s.pos_rank_half_ppr), rk(s.pos_rank_std), s.tm_off_snp && s.off_snp ? s.tm_off_snp : null];
  }
  return json({ season: Number(season), week: Number(week), players: out }, 200, 1800);
}

// One week of per-look efficiency and opportunity for every RB/WR/TE (Skill and role): { season, week, players: { sleeperId: row },
//   teams: { KC: row } } where row = [offSnaps, teamOffSnaps, targets, catches, recYd, recFirstDowns, yardsAfterCatch, redZoneTargets,
//   drops, carries, rushYd, rushFirstDowns, rushYdAfterContact, brokenTackles, redZoneCarries, recTd, rushTd]. Team rows come from
//   Sleeper's TEAM_XX totals (no snaps), so a player's share of his team's targets and carries is exact for the weeks he played.
async function effStats(season, week) {
  const r = await fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + week, { headers: UA });
  if (!r.ok) return json({ error: "Stats unavailable for week " + week + " (" + r.status + ")" }, 502, 0);
  const all = await r.json(), players = {}, teams = {};
  const n = v => Math.round((Number(v) || 0) * 10) / 10;
  const row = s => [n(s.off_snp), n(s.tm_off_snp), n(s.rec_tgt), n(s.rec), n(s.rec_yd), n(s.rec_fd), n(s.rec_yar), n(s.rec_rz_tgt), n(s.rec_drop),
    n(s.rush_att), n(s.rush_yd), n(s.rush_fd), n(s.rush_yac), n(s.rush_btkl), n(s.rush_rz_att), n(s.rec_td), n(s.rush_td)];
  for (const id in all) {
    const s = all[id] || {};
    if (id.startsWith("TEAM_")) { if (s.rec_tgt || s.rush_att) teams[id.slice(5)] = row(s); continue; }
    if (!/^\d+$/.test(id) || !(s.rec_tgt || s.rush_att)) continue;
    players[id] = row(s);
  }
  return json({ season: Number(season), week: Number(week), players, teams }, 200, 1800);
}

// One week of long plays for every back, receiver and tight end (Big plays): { season, week, players: { sleeperId: [targets,
//   catches, catches of 20+ yards, catches of 40+, longest catch, longest touchdown catch, touchdown catches of 40+, carries,
//   rushing yards, runs of 40+, longest run, longest touchdown run] } }. Sleeper counts catches by length (rec_20_29,
//   rec_30_39, rec_40p) but runs only at 40+, and gives the longest play and longest touchdown of each kind per game, so the
//   app can tell how much of a player's scoring came on plays of 40+ yards and whether his big catches usually bring that much.
async function bigStats(season, week) {
  const r = await fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + week, { headers: UA });
  if (!r.ok) return json({ error: "Stats unavailable for week " + week + " (" + r.status + ")" }, 502, 0);
  const all = await r.json(), players = {};
  const n = v => Math.round(Number(v) || 0);
  for (const id in all) {
    const s = all[id] || {};
    if (!/^\d+$/.test(id) || !(s.rec_tgt || s.rush_att)) continue;
    players[id] = [n(s.rec_tgt), n(s.rec), n(s.rec_20_29) + n(s.rec_30_39) + n(s.rec_40p), n(s.rec_40p), n(s.rec_lng), n(s.rec_td_lng), n(s.rec_td_40p),
      n(s.rush_att), n(s.rush_yd), n(s.rush_40p), n(s.rush_lng), n(s.rush_td_lng)];
  }
  return json({ season: Number(season), week: Number(week), players }, 200, 1800);
}

// One week's raw scoring stats for every offensive player, so the app can score them under any league's rules (bonuses
// and long touchdowns included): { keys: [statName, ...], players: { sleeperId: [keyIndex, value, keyIndex, value, ...] } }.
const RSTAT_SKIP = /_lng$|_ypa$|_ypc$|_ypr$|_ypt$|_rtg$|_pct$|_air_yd$|_yar$|^bonus_(def|sack|tkl)|^rec_drop$|^rush_btkl$|^rush_yac$|^rush_tkl_loss/;
const RSTAT_EXTRA = new Set(["rec", "fum", "fum_lost", "fum_rec_td", "kr_td", "pr_td", "kr_yd", "pr_yd", "gp", "off_snp", "pts_ppr", "pass_td_lng", "rush_td_lng", "rec_td_lng"]);
async function rawWeekStats(season, week) {
  const r = await fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + week, { headers: UA });
  if (!r.ok) return json({ error: "Stats unavailable for week " + week + " (" + r.status + ")" }, 502, 0);
  const all = await r.json(), keys = [], idx = {}, out = {};
  const ok = k => RSTAT_EXTRA.has(k) || (/^(pass|rush|rec|bonus)_/.test(k) && !RSTAT_SKIP.test(k));
  for (const id in all) {
    const s = all[id] || {}, row = [];
    let real = false;
    for (const k in s) {
      const v = Number(s[k]);
      if (!v || !ok(k)) continue;
      if (idx[k] == null) { idx[k] = keys.length; keys.push(k); }
      row.push(idx[k], Math.round(v * 100) / 100);
      if (k !== "gp" && k !== "off_snp" && k !== "pts_ppr") real = true;
    }
    if (real || s.off_snp) out[id] = row;
  }
  return json({ season: Number(season), week: Number(week), keys, players: out }, 200, 1800);
}

// This week's projected points for every skill player: { sleeperId: [ppr, half, std] }.
async function weekProjections(season, week) {
  const out = {};
  for (const pos of ["QB", "RB", "WR", "TE"]) {
    const r = await fetch("https://api.sleeper.com/projections/nfl/" + season + "/" + week + "?season_type=regular&position[]=" + pos + "&order_by=pts_ppr", { headers: UA });
    if (!r.ok) continue;
    for (const x of await r.json()) {
      const s = x.stats || {}, id = x.player_id;
      if (!id) continue;
      out[id] = [Number(s.pts_ppr || 0), Number(s.pts_half_ppr ?? s.pts_ppr ?? 0), Number(s.pts_std ?? 0)];
    }
  }
  if (!Object.keys(out).length) return json({ error: "Projections unavailable" }, 502, 0);
  return json(out, 200, 1800);
}

// Snap share and usage for the last three weeks: { sleeperId: [snap%, prev snap%, targets, prev targets, carries, prev carries] }.
async function roles(season, week) {
  const weeks = [week - 1, week - 2, week - 3].filter(w => w >= 1);
  if (!weeks.length) return json({ week: 0, players: {} }, 200, 3600);
  const data = await Promise.all(weeks.map(w => fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + w, { headers: UA }).then(r => r.ok ? r.json() : {}).catch(() => ({}))));
  const pct = s => s && s.tm_off_snp ? (s.off_snp || 0) / s.tm_off_snp : null;
  const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const r1 = n => n == null ? null : Math.round(n * 10) / 10;
  const out = {};
  for (const id in data[0]) {
    const s0 = data[0][id], p0 = pct(s0);
    if (p0 == null) continue;
    const prev = data.slice(1).map(d => d[id]).filter(x => pct(x) != null);
    out[id] = [Math.round(p0 * 100), prev.length ? Math.round(avg(prev.map(pct)) * 100) : null,
      s0.rec_tgt || 0, prev.length ? r1(avg(prev.map(x => x.rec_tgt || 0))) : null,
      s0.rush_att || 0, prev.length ? r1(avg(prev.map(x => x.rush_att || 0))) : null];
  }
  return json({ week: weeks[0], players: out }, 200, 21600);
}

// Players marked as keepers on a Fleaflicker team page (pin icon), plus the league's keeper limit.
async function fleaKeepers(lid, tid) {
  const r = await fetch("https://www.fleaflicker.com/nfl/leagues/" + lid + "/teams/" + tid, { headers: { "User-Agent": UA["User-Agent"] } });
  if (!r.ok) return json({ error: "Team page unavailable" }, 502, 0);
  const h = await r.text(), kept = [];
  for (const row of h.split("<tr")) {
    const m = row.match(/\/players\/[a-z0-9-]*?-(\d+)"/);
    if (m && row.includes("fa-thumb-tack")) kept.push(m[1]);
  }
  const mx = h.match(/data-max-allowed="(\d+)"/);
  return json({ max: mx ? Number(mx[1]) : null, kept: [...new Set(kept)] }, 200, 600);
}

// Playoff format from the league's public playoffs page: first playoff week and number of playoff teams.
async function fleaPlayoffs(id) {
  const r = await fetch("https://www.fleaflicker.com/nfl/leagues/" + id + "/playoffs", { headers: { "User-Agent": UA["User-Agent"] } });
  if (!r.ok) return json({ error: "Playoff page unavailable" }, 502, 0);
  const t = (await r.text()).replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const i = t.indexOf("Round 1 ");
  let start = null, teams = null;
  if (i >= 0) {
    const m = t.slice(i).match(/^Round 1 (\d+)/); if (m) start = Number(m[1]);
    const seeds = [...t.slice(i, i + 4000).matchAll(/#(\d+) /g)].map(x => Number(x[1]));
    if (seeds.length) teams = Math.max(...seeds);
  }
  return json({ start, teams }, 200, 86400);
}

// One page (10) of a Fleaflicker league's completed trades, slimmed to what the trade report card needs.
async function fleaTrades(lid, offset) {
  const r = await fetch("https://www.fleaflicker.com/api/FetchTrades?sport=NFL&filter=TRADES_COMPLETED&league_id=" + lid + (offset ? "&result_offset=" + offset : ""), { headers: UA });
  if (!r.ok) return json({ error: "Fleaflicker answered " + r.status + " for this league's trades." }, 502, 0);
  const d = await r.json();
  const team = t => ({ id: String((t || {}).id || ""), name: (t || {}).name || "", logo: (t || {}).logoUrl || "" });
  const trades = (d.trades || []).map(t => ({
    id: String(t.id), t: Number(t.approvedOn || t.proposedOn || 0), desc: t.description || "",
    sides: (t.teams || []).map(s => Object.assign(team(s.team), {
      players: (s.playersObtained || []).map(x => { const p = x.proPlayer || {}; return { id: String(p.id), name: p.nameFull || "", pos: p.position || "", team: p.proTeamAbbreviation || "", img: p.headshotUrl || "" }; }),
      picks: (s.picksObtained || []).map(x => { const pk = x.draftPick || x, sl = pk.slot || {}; return { season: Number(pk.season) || 0, round: Number(sl.round || pk.round) || 0, slot: Number(sl.slot) || 0, overall: Number(sl.overall) || 0, from: ((pk.originalOwner || {}).name) || "" }; })
    }))
  }));
  return json({ total: Number(d.resultTotal) || trades.length, next: d.resultOffsetNext != null ? Number(d.resultOffsetNext) : null, trades }, 200, 600);
}

// Every game of one Fleaflicker season (regular season and playoffs), for league history and rivalries.
async function fleaHistory(lid, season) {
  const get = u => fetch("https://www.fleaflicker.com/api/" + u, { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null);
  const st = await get("FetchLeagueStandings?sport=NFL&league_id=" + lid + "&season=" + season);
  if (!st) return json({ error: "Fleaflicker didn't answer for " + season + "." }, 502, 0);
  if (Number(st.season) !== Number(season)) return json({ season: Number(season), missing: true }, 200, 86400);
  const first = await get("FetchLeagueScoreboard?sport=NFL&league_id=" + lid + "&season=" + season + "&scoring_period=1");
  const periods = ((first || {}).eligibleSchedulePeriods || []).map(x => x.ordinal || x.value).filter(Boolean).slice(0, 22);
  // Fleaflicker answers a season the league didn't exist in with the current season, without a season tag.
  const low = ((first || {}).schedulePeriod || {}).low || {}, now = new Date(), curSeason = now.getUTCMonth() < 2 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  if (!first || (low.season ? Number(low.season) !== Number(season) : Number(season) !== curSeason)) return json({ season: Number(season), missing: true }, 200, 86400);
  const boards = [first].concat(await Promise.all(periods.filter(w => w !== 1).map(w => get("FetchLeagueScoreboard?sport=NFL&league_id=" + lid + "&season=" + season + "&scoring_period=" + w))));
  const team = t => ({ id: String((t || {}).id || ""), name: (t || {}).name || "", logo: (t || {}).logoUrl || "" });
  const sc = x => { const v = ((x || {}).score || {}).value; return v == null ? null : Number(v); };
  const games = [];
  let live = false;
  boards.forEach((b, i) => {
    if (!b) return;
    const wk = (b.schedulePeriod || {}).ordinal || periods[i] || i + 1;
    (b.games || []).forEach(g => {
      if (!g.isFinalScore) { live = true; return; }
      games.push({ wk, a: team(g.away), h: team(g.home), as: sc(g.awayScore), hs: sc(g.homeScore), po: !!g.isPlayoffs, ch: !!g.isChampionshipGame, cons: !!g.isConsolation });
    });
  });
  const teams = [];
  (st.divisions || []).forEach(d => (d.teams || []).forEach(t => teams.push(Object.assign(team(t), { w: (t.recordOverall || {}).wins || 0, l: (t.recordOverall || {}).losses || 0, t: (t.recordOverall || {}).ties || 0, pf: Number((t.pointsFor || {}).value) || 0 }))));
  return json({ season: Number(season), teams, games, live }, 200, live ? 1800 : 604800);
}

// NFL schedule for a season: { week: { TEAM: "OPP" or "@OPP" } } (ESPN abbreviations).
async function nflSchedule(season) {
  const weeks = await Promise.all(Array.from({ length: 18 }, (_, i) => fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=" + season + "&seasontype=2&week=" + (i + 1), { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null)));
  const out = {};
  weeks.forEach((d, i) => {
    if (!d) return;
    const w = out[i + 1] = {};
    for (const e of d.events || []) {
      const c = (e.competitions || [])[0] || {}, cs = c.competitors || [];
      const home = cs.find(x => x.homeAway === "home"), away = cs.find(x => x.homeAway === "away");
      if (!home || !away) continue;
      const h = (home.team || {}).abbreviation, a = (away.team || {}).abbreviation;
      w[h] = a; w[a] = "@" + h;
    }
  });
  if (!Object.keys(out).length) return json({ error: "NFL schedule unavailable" }, 502, 0);
  return json({ season: Number(season), weeks: out }, 200, 86400);
}

// The NFL playoff race for Rest watch: every team's conference, division and ESPN seed/clinch flag, plus every
// regular-season game with its score and state, so the app can play out the rest of the season.
// { season, teams: [{ a, n, conf, div, seed, cl }], games: [[week, away, home, awayPts, homePts, state 0 pre / 1 live / 2 final]] }
async function nflRace(season) {
  const [stR, ...weeks] = await Promise.all([
    fetch("https://site.api.espn.com/apis/v2/sports/football/nfl/standings?level=3&season=" + season, { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null),
    ...Array.from({ length: 18 }, (_, i) => fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=" + season + "&seasontype=2&week=" + (i + 1), { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null))
  ]);
  const teams = [];
  for (const c of (stR && stR.children) || []) for (const dv of c.children || []) for (const e of ((dv.standings || {}).entries) || []) {
    const t = e.team || {}, s = {};
    (e.stats || []).forEach(x => { s[x.name] = x.displayValue != null ? x.displayValue : x.value; });
    teams.push({ a: t.abbreviation || "", n: t.displayName || t.name || "", conf: c.abbreviation || "", div: dv.name || "", seed: Number(s.playoffSeed) || null, cl: String(s.clincher || "").replace(/[^a-z*]/gi, "").slice(0, 2) });
  }
  const games = [];
  weeks.forEach((d, i) => {
    for (const e of (d && d.events) || []) {
      const c = (e.competitions || [])[0] || {}, cs = c.competitors || [];
      const home = cs.find(x => x.homeAway === "home"), away = cs.find(x => x.homeAway === "away");
      if (!home || !away) continue;
      const st = ((c.status || {}).type || {}).state, n = x => x.score == null || x.score === "" ? null : Number(x.score);
      games.push([i + 1, (away.team || {}).abbreviation, (home.team || {}).abbreviation, n(away), n(home), st === "post" ? 2 : st === "in" ? 1 : 0]);
    }
  });
  if (teams.length < 32 || !games.length) return json({ error: "NFL standings unavailable" }, 502, 0);
  const live = games.some(g => g[5] === 1);
  return json({ season: Number(season), teams, games }, 200, live ? 300 : 1800);
}

// Fantasy points each defense allowed to each position in one week: { TEAM: { QB, RB, WR, TE, K, DEF, DX } } (PPR, half, std).
async function allowedWeek(ctx, season, week) {
  const [statsR, boardR, plR] = await Promise.all([
    fetch("https://api.sleeper.app/v1/stats/nfl/regular/" + season + "/" + week, { headers: UA }),
    fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=" + season + "&seasontype=2&week=" + week, { headers: UA }),
    cached(ctx, "players-v4", 21600, slimPlayers)
  ]);
  if (!statsR.ok || !boardR.ok || plR.status !== 200) return json({ error: "Stats unavailable for week " + week }, 502, 0);
  const [stats, board, pl] = await Promise.all([statsR.json(), boardR.json(), plR.json()]);
  const opp = {};
  for (const e of board.events || []) {
    const c = (e.competitions || [])[0] || {}, st = ((c.status || {}).type || {}).state;
    if (st !== "post") continue;
    const cs = (c.competitors || []).map(x => (x.team || {}).abbreviation);
    if (cs.length === 2) { opp[cs[0]] = cs[1]; opp[cs[1]] = cs[0]; }
  }
  const ESPN = { WAS: "WSH", LA: "LAR", JAC: "JAX" };
  const out = {};
  for (const id in stats) {
    const p = pl[id], s = stats[id];
    if (!p || !["QB", "RB", "WR", "TE", "K", "DEF"].includes(p[1]) || !s || !(s.gp || s.off_snp)) continue;
    const t = ESPN[p[2]] || p[2], o = opp[t];
    if (!o) continue;
    // For K and DEF too: what kickers and defenses facing this team scored (a defense's points come against the other team's offense).
    const a = (out[o] = out[o] || {}), v = (a[p[1]] = a[p[1]] || [0, 0, 0]);
    const std = s.pts_std || 0;
    v[0] += s.pts_ppr != null ? s.pts_ppr : std; v[1] += s.pts_half_ppr != null ? s.pts_half_ppr : std; v[2] += std;
    // DX: sacks, takeaways and points this offense gave the defense it faced (for the streaming "why").
    if (p[1] === "DEF") a.DX = [s.sack || 0, (s.int || 0) + (s.fum_rec || 0), s.pts_allow != null ? s.pts_allow : 0];
  }
  for (const t in out) for (const pos in out[t]) out[t][pos] = out[t][pos].map(x => Math.round(x * 10) / 10);
  const done = Object.keys(opp).length > 0;
  return json({ season: Number(season), week: Number(week), teams: out }, 200, done ? 604800 : 1800);
}

// Formats people actually use, so the daily job knows what to refresh.
async function noteValueFormat(env, fmt) {
  if (!env.SNAP) return;
  const m = (await env.SNAP.get("vfmts", "json").catch(() => null)) || {};
  const today = new Date().toISOString().slice(0, 10);
  if (m[fmt] === today) return;
  m[fmt] = today;
  for (const k of Object.keys(m)) if (Date.now() - Date.parse(m[k]) > 21 * 864e5) delete m[k];
  await env.SNAP.put("vfmts", JSON.stringify(m));
}
// Every morning at 5:11 AM Eastern: recompute values for every format in use, save a snapshot
// (for "today" and "this week" changes), and put the fresh numbers in the edge cache.
export async function dailyValues(env, force) {
  const now = new Date();
  if (!force && !(now.getUTCHours() === 10 && now.getUTCMinutes() === 11)) return { skipped: true };
  if (!env.SNAP) return { error: "no KV" };
  const m = (await env.SNAP.get("vfmts", "json").catch(() => null)) || { "1/16/2/1": "x", "1/12/1/0": "x", "1/12/2/1": "x" };
  const day = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const done = [];
  for (const fmt of Object.keys(m).slice(0, 10)) {
    const [ppr, real, qbs, dyn] = fmt.split("/"), t = Number(real), teams = t <= 11 ? 10 : t <= 13 ? 12 : 14;
    try {
      const res = await tradeValues(ppr, teams, Number(qbs), dyn === "1", t, env);
      if (res.status !== 200) continue;
      const body = await res.clone().json(), snap = {};
      // [Snap Count value, trade-market price]: the market half lets the accuracy report check later whether prices moved our way.
      for (const k in body.values) if (k[0] !== "f" && !k.startsWith("pick:")) snap[k] = [body.values[k][0], body.values[k][8]];
      await env.SNAP.put("vsnap:" + fmt + ":" + day, JSON.stringify(snap), { expirationTtl: 45 * 864e5 / 1000 });
      const copy = new Response(res.body, res); copy.headers.set("cache-control", "public, max-age=10800");
      await caches.default.put(new Request("https://snapcount.cache/values16/" + fmt), copy);
      done.push(fmt);
    } catch (e) {}
  }
  return { day, done };
}

export { ChatRoom };
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === "/" || p === "/index.html") {
        return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
      }
      const st = staticRoute(p);
      if (st) return st;
      if (p === "/api/taunt") return tauntRoute(request, env);
      if (p === "/api/bets") return betsRoute(request, env, url);
      if (p === "/api/offers") return offersRoute(request, env, url);
      if (p.startsWith("/listen/")) return listenPage(env, url);
      if (p === "/api/party") return partyRoute(request, env, url);
      if (p === "/api/poll") return pollRoute(request, env, url);
      if (p === "/api/claims") return claimsRoute(request, env, url);
      if (p === "/api/iq") return iqRoute(env, url);
      if (p === "/api/picks") return picksRoute(request, env, url);
      if (p === "/api/rules") return rulesRoute(request, env, url);
      if (p === "/api/receipts") return receiptsRoute(request, env, url);
      if (p === "/api/autopilot") return autopilotRoute(request, env, url);
      if (p === "/api/punish" || p === "/api/punish/photo" || p === "/api/punish/img") return punishRoute(request, env, url);
      if (p === "/api/awards") { const lid = url.searchParams.get("lid") || ""; if (!/^\d{1,10}$/.test(lid)) return json({ error: "Bad league" }, 400, 0); return json({ awards: await hotGet(env, "awardsdata:" + lid) }, 200, 300); }
      if (p === "/api/highlights") return cached(ctx, "highlights", 300, () => highlightsRoute(env));
      if (p.startsWith("/api/push/")) return alertsRoute(request, env, p, url);
      if (p === "/api/coach") return coachRoute(request, env);
      if (p === "/api/tts") return ttsRoute(request, env);
      if (p === "/api/market") {
        if (request.method !== "POST" || !env.SNAP) return marketRoute(request, url, env);
        const key = "mkt:" + (url.searchParams.get("p") || "") + ":" + (url.searchParams.get("lid") || "");
        const before = (await env.SNAP.get(key, "json")) || {};
        const r = await marketRoute(request, url, env);
        if (r.status === 200) ctx.waitUntil(notifyMarket(env, url.searchParams.get("p"), url.searchParams.get("lid"), before, key).catch(() => {}));
        return r;
      }
      if (p === "/api/pickem") return pickemRoute(request, url, env);
      if (p === "/api/sync") return syncRoute(request, url, env);
      if (p === "/api/prospects") return json(PROSPECTS, 200, 3600);
      if (p === "/api/transcribe") return transcribeRoute(request, env);
      if (p === "/api/hookpost") return hookPostRoute(request);
      if (p === "/api/espn-lineup") return espnLineupRoute(request);
      if (p === "/api/mfl-login") return mflLoginRoute(request);
      if (p === "/api/flea-login") return fleaLoginRoute(request);
      if (p === "/api/flea-lineup") return fleaLineupRoute(request);
      if (p === "/api/flea-move") return fleaMoveRoute(request);
      if (p === "/api/mfl-lineup") return mflLineupRoute(request);
      if (p === "/api/espn") return espnRoute(request, url, ctx);
      if (p === "/api/mfl") return mflRoute(url, ctx);
      if (p === "/api/scores") return cached(ctx, "scores/" + url.search, 30, () => scoresRoute(url));
      if (p === "/api/cfb/teams") return cached(ctx, "cfbteams", 86400, cfbTeams);
      if (p === "/api/upset") return cached(ctx, "upset/" + url.search, 600, () => upsetRoute(url, env));
      if (p === "/api/betinfo") return cached(ctx, "bet/" + url.search, 60, () => betInfoRoute(url, env));
      if (p === "/api/plays") return cached(ctx, "plays", 20, async () => { const j = await hotGet(env, "plays:state"); return json({ ev: (j && j._ev) || [] }, 200, 20); });
      if (p === "/cal.ics" || p === "/api/cal.ics") return cached(ctx, "cal/" + url.search, 21600, () => calendarRoute(url));
      if (p === "/api/injuries") return cached(ctx, "injuries", 300, injuriesRoute);
      if (p.startsWith("/api/sleeper/")) {
        const rest = p.slice("/api/sleeper/".length);
        if (!/^[A-Za-z0-9_\-\/.]+$/.test(rest)) return json({ error: "Bad path" }, 400, 0);
        const ttl = rest.startsWith("state/") ? 300 : rest.includes("/matchups/") ? 45 : rest.includes("trending") ? 900 : 120;
        const target = "https://api.sleeper.app/v1/" + rest + url.search;
        return cached(ctx, "s/" + rest + url.search, ttl, () => upstream(target, ttl));
      }
      if (p === "/api/players") return cached(ctx, "players-v4", 21600, slimPlayers);
      if (p === "/api/agebook") return cached(ctx, "agebook1", 86400, ageBook);
      if (p.startsWith("/api/flea/")) {
        const ep = p.slice("/api/flea/".length);
        if (!FLEA_OK.has(ep)) return json({ error: "Unsupported Fleaflicker request" }, 400, 0);
        const ttl = ep === "FetchLeagueScoreboard" || ep === "FetchLeagueBoxscore" ? 45 : 180;
        const target = "https://www.fleaflicker.com/api/" + ep + url.search;
        return cached(ctx, "f/" + ep + url.search, ttl, () => upstream(target, ttl));
      }
      if (p === "/api/scoreboard") { const wk = url.searchParams.get("week"); if (wk && /^\d{1,2}$/.test(wk)) return cached(ctx, "scoreboard2:" + wk, 600, () => scoreboard(wk)); return cached(ctx, "scoreboard3", 30, () => scoreboard()); }
      if (p === "/api/weather") return cached(ctx, "weather1", 1800, async () => { const w = await gameWeather(); return json(w, w.source || !w.games.some(g => !g.indoor) ? 200 : 203, w.source ? 1800 : 60); }); // 203 = forecast missing, not cached
      if (p === "/api/sstats") {
        const season = url.searchParams.get("season") || "";
        if (!/^\d{4}$/.test(season)) return json({ error: "Bad season" }, 400, 0);
        return cached(ctx, "sstats/" + season, 1800, () => seasonStats(season));
      }
      if (p === "/api/cstats") {
        const season = url.searchParams.get("season") || "", now = new Date();
        if (!/^\d{4}$/.test(season) || +season < 2012 || +season > now.getUTCFullYear()) return json({ error: "Bad season" }, 400, 0);
        // Finished seasons never change: keep them a week. The season under way refreshes every 30 minutes.
        const done = +season < now.getUTCFullYear() - 1 || (+season === now.getUTCFullYear() - 1 && now.getUTCMonth() >= 1);
        const ttl = done ? 604800 : 1800;
        return cached(ctx, "cstats2/" + season, ttl, () => careerSeason(season, ttl));
      }
      if (p === "/api/values/refresh") {
        const last = Number(await env.SNAP.get("vref").catch(() => 0)) || 0;
        if (Date.now() - last < 15 * 60000) return json({ error: "Values were refreshed in the last 15 minutes." }, 429, 0);
        await env.SNAP.put("vref", String(Date.now()));
        return json(await dailyValues(env, true), 200, 0);
      }
      if (p === "/api/values") {
        const ppr = ["0", "0.5", "1"].includes(url.searchParams.get("ppr")) ? url.searchParams.get("ppr") : "1";
        const t = Number(url.searchParams.get("teams")) || 12, teams = t <= 11 ? 10 : t <= 13 ? 12 : 14;
        const qbs = url.searchParams.get("qbs") === "2" ? 2 : 1;
        const dyn = url.searchParams.get("dyn") === "1";
        const real = Math.min(32, Math.max(4, t));
        ctx.waitUntil(noteValueFormat(env, ppr + "/" + real + "/" + qbs + "/" + (dyn ? 1 : 0)));
        return cached(ctx, "values16/" + ppr + "/" + real + "/" + qbs + "/" + (dyn ? 1 : 0), 10800, () => tradeValues(ppr, teams, qbs, dyn, real, env));
      }
      if (p.startsWith("/api/show")) return showRoute(request, url, env);
      if (p === "/api/version") return json({ build: "__BUILDID__" }, 200, 0);
      if (p === "/api/comm") return commRoute(request, url, env);
      if (p === "/api/chat" || p.startsWith("/api/chat/") || p.startsWith("/api/groupme/") || p.startsWith("/g/") || p.startsWith("/p/")) return chatRoute(request, url, env);
      if (p === "/api/ping") {
        // One write per device per day, only when that day's mark isn't there yet. Nothing personal: a random device id,
        // whether the app is installed, and which league sites it uses.
        const dev = url.searchParams.get("d") || "";
        if (!env.SNAP || !/^[a-f0-9]{16,64}$/.test(dev)) return json({ ok: false }, 200, 0);
        const k = "use:" + new Date().toISOString().slice(0, 10) + ":" + dev;
        if (!(await env.SNAP.get(k))) await env.SNAP.put(k, "1", { expirationTtl: 70 * 86400, metadata: { i: url.searchParams.get("i") === "1" ? 1 : 0, s: String(url.searchParams.get("s") || "").replace(/[^a-z,]/g, "").slice(0, 40) } });
        return json({ ok: true }, 200, 0);
      }
      if (p === "/api/usage") {
        if (url.searchParams.get("lid") !== OWNER.lid || url.searchParams.get("team") !== OWNER.team) return json({ error: "Not available" }, 403, 0);
        const days = {}, firstSeen = {};
        let cursor;
        do { const r = await env.SNAP.list({ prefix: "use:", cursor }); for (const k of r.keys) { const [, d, dev] = k.name.split(":"); (days[d] = days[d] || []).push({ dev, m: k.metadata || {} }); if (!firstSeen[dev] || d < firstSeen[dev]) firstSeen[dev] = d; } cursor = r.list_complete ? null : r.cursor; } while (cursor);
        const rows = Object.keys(days).sort().map(d => ({ d, active: days[d].length, fresh: days[d].filter(x => firstSeen[x.dev] === d).length, installed: days[d].filter(x => x.m.i).length, sites: days[d].reduce((o, x) => { String(x.m.s || "").split(",").filter(Boolean).forEach(k => o[k] = (o[k] || 0) + 1); return o; }, {}) }));
        const now = Date.now(), within = n => new Set(Object.entries(days).filter(([d]) => now - Date.parse(d) < n * 864e5).flatMap(([, a]) => a.map(x => x.dev))).size;
        let ai = {}; try { if (env.CHAT) ai = await (await env.CHAT.get(env.CHAT.idFromName("stats")).fetch("https://chat/counts?day=" + new Date().toISOString().slice(0, 10))).json(); } catch (e) {}
        return json({ rows, total: Object.keys(firstSeen).length, wau: within(7), mau: within(30), health: (await env.SNAP.get("health:last", "json")) || null, ai }, 200, 0);
      }
      if (p === "/api/health") {
        if (url.searchParams.get("run") === "1") { const last = env.SNAP && await env.SNAP.get("health:last", "json"); if (last && Date.now() - last.at < 60000) return json(last, 200, 0); const r = await healthCheck(env); return json({ at: Date.now(), res: r }, 200, 0); }
        return json((env.SNAP && await env.SNAP.get("health:last", "json")) || { at: null, res: [] }, 200, 0);
      }
      if (p === "/api/phist") {
        const fc = /^\d{1,7}$/.test(url.searchParams.get("fc") || "") ? url.searchParams.get("fc") : null, sid = /^[\w-]{1,20}$/.test(url.searchParams.get("sid") || "") ? url.searchParams.get("sid") : null;
        const ppr = ["0", "0.5", "1"].includes(url.searchParams.get("ppr")) ? url.searchParams.get("ppr") : "1", t = Math.min(32, Math.max(4, Number(url.searchParams.get("teams")) || 12));
        const qbs = url.searchParams.get("qbs") === "2" ? 2 : 1, dyn = url.searchParams.get("dyn") === "1", fmt = ppr + "/" + t + "/" + qbs + "/" + (dyn ? 1 : 0);
        return cached(ctx, "phist1/" + fmt + "/" + fc + "/" + sid, 21600, () => playerHistory(env, fc, fmt, sid, dyn, qbs, t <= 11 ? 10 : t <= 13 ? 12 : 14, ppr));
      }
      if (p === "/api/accuracy") {
        const ppr = ["0", "0.5", "1"].includes(url.searchParams.get("ppr")) ? url.searchParams.get("ppr") : "1", t = Math.min(32, Math.max(4, Number(url.searchParams.get("teams")) || 12));
        const qbs = url.searchParams.get("qbs") === "2" ? 2 : 1, dyn = url.searchParams.get("dyn") === "1";
        if (!env.SNAP) return json({ ready: false, reason: "no-storage" }, 200, 0);
        // Use this exact format's snapshots, or the nearest format that has them (same QBs and dynasty/redraft).
        let fmt = ppr + "/" + t + "/" + qbs + "/" + (dyn ? 1 : 0);
        const known = (await env.SNAP.get("vfmts", "json").catch(() => null)) || {};
        if (!known[fmt]) { const alt = Object.keys(known).filter(f => f.endsWith("/" + qbs + "/" + (dyn ? 1 : 0))).sort((a, b) => Math.abs(+a.split("/")[1] - t) - Math.abs(+b.split("/")[1] - t))[0]; if (alt) fmt = alt; }
        return cached(ctx, "acc1/" + fmt, 43200, () => accuracy(env, fmt));
      }
      if (p === "/api/idpvalues") {
        const t = Math.min(32, Math.max(4, Number(url.searchParams.get("teams")) || 12)), dyn = url.searchParams.get("dyn") === "1";
        return cached(ctx, "idp2/" + t + "/" + (dyn ? 1 : 0), 10800, async () => {
          // Borrow the offensive value curve so a defender's number means the same thing as a receiver's.
          const base = await tradeValues("1", t <= 11 ? 10 : t <= 13 ? 12 : 14, 1, dyn, t, env).then(r => r.json()).catch(() => ({ values: {} }));
          const scale = [...new Set(Object.entries(base.values || {}).filter(([k]) => !k.startsWith("pick:") && k[0] !== "f").map(([, r]) => r[0]))].sort((a, b) => b - a);
          return idpValues(t, dyn, scale.length ? scale : [6000]);
        });
      }
      if (p === "/api/wstats") {
        const season = url.searchParams.get("season") || "", week = Number(url.searchParams.get("week") || 0), fresh = url.searchParams.get("fresh") === "1";
        if (!/^\d{4}$/.test(season) || !(week >= 1 && week <= 18)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "wstats2/" + season + "/" + week + "/" + (fresh ? 1 : 0), fresh ? 600 : 43200, () => weekStats(season, week));
      }
      if (p === "/api/estats") {
        const season = url.searchParams.get("season") || "", week = Number(url.searchParams.get("week") || 0), fresh = url.searchParams.get("fresh") === "1";
        if (!/^\d{4}$/.test(season) || !(week >= 1 && week <= 18)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "estats1/" + season + "/" + week + "/" + (fresh ? 1 : 0), fresh ? 600 : 43200, () => effStats(season, week));
      }
      if (p === "/api/bstats") {
        const season = url.searchParams.get("season") || "", week = Number(url.searchParams.get("week") || 0), fresh = url.searchParams.get("fresh") === "1";
        if (!/^\d{4}$/.test(season) || !(week >= 1 && week <= 18)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "bstats1/" + season + "/" + week + "/" + (fresh ? 1 : 0), fresh ? 600 : 43200, () => bigStats(season, week));
      }
      if (p === "/api/rstats") {
        const season = url.searchParams.get("season") || "", week = Number(url.searchParams.get("week") || 0), fresh = url.searchParams.get("fresh") === "1";
        if (!/^\d{4}$/.test(season) || !(week >= 1 && week <= 18)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "rstats1/" + season + "/" + week + "/" + (fresh ? 1 : 0), fresh ? 600 : 43200, () => rawWeekStats(season, week));
      }
      if (p === "/api/proj") {
        const season = url.searchParams.get("season") || "", week = url.searchParams.get("week") || "";
        if (!/^\d{4}$/.test(season) || !/^\d{1,2}$/.test(week)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "proj/" + season + "/" + week, 1800, () => weekProjections(season, week));
      }
      if (p === "/api/roles") {
        const season = url.searchParams.get("season") || "", week = Number(url.searchParams.get("week") || 0);
        if (!/^\d{4}$/.test(season) || !(week >= 1 && week <= 22)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "roles/" + season + "/" + week, 21600, () => roles(season, week));
      }
      if (p === "/api/flea-keepers") {
        const lid = (url.searchParams.get("league_id") || "").replace(/\D/g, ""), tid = (url.searchParams.get("team_id") || "").replace(/\D/g, "");
        if (!lid || !tid) return json({ error: "Missing league or team" }, 400, 0);
        return cached(ctx, "fkp/" + lid + "/" + tid, 600, () => fleaKeepers(lid, tid));
      }
      if (p === "/api/nflsched") {
        const season = url.searchParams.get("season") || "";
        if (!/^\d{4}$/.test(season)) return json({ error: "Bad season" }, 400, 0);
        return cached(ctx, "nflsched/" + season, 86400, () => nflSchedule(season));
      }
      if (p === "/api/nflrace") {
        const season = url.searchParams.get("season") || "";
        if (!/^\d{4}$/.test(season)) return json({ error: "Bad season" }, 400, 0);
        return cached(ctx, "nflrace1/" + season, 600, () => nflRace(season));
      }
      if (p === "/api/allowed") {
        const season = url.searchParams.get("season") || "", week = Number(url.searchParams.get("week") || 0);
        if (!/^\d{4}$/.test(season) || !(week >= 1 && week <= 18)) return json({ error: "Bad season or week" }, 400, 0);
        return cached(ctx, "allowed2/" + season + "/" + week, 21600, () => allowedWeek(ctx, season, week));
      }
      if (p === "/api/flea-history") {
        const lid = (url.searchParams.get("league_id") || "").replace(/\D/g, ""), season = (url.searchParams.get("season") || "").replace(/\D/g, "");
        if (!lid || !/^\d{4}$/.test(season)) return json({ error: "Missing league or season" }, 400, 0);
        return cached(ctx, "fhist/" + lid + "/" + season, Number(season) >= new Date().getUTCFullYear() ? 1800 : 604800, () => fleaHistory(lid, season));
      }
      if (p === "/api/flea-trades") {
        const lid = (url.searchParams.get("league_id") || "").replace(/\D/g, ""), off = Math.min(5000, Number((url.searchParams.get("offset") || "0").replace(/\D/g, "")) || 0);
        if (!lid) return json({ error: "Missing league" }, 400, 0);
        return cached(ctx, "ftr/" + lid + "/" + off, 600, () => fleaTrades(lid, off));
      }
      if (p === "/api/flea-playoffs") {
        const id = (url.searchParams.get("league_id") || "").replace(/\D/g, "");
        if (!id) return json({ error: "Missing league" }, 400, 0);
        return cached(ctx, "fpo/" + id, 86400, () => fleaPlayoffs(id));
      }
      if (p === "/api/breaking") {
        if (!env.CHAT) return json({ items: [] }, 200, 0);
        const r = await env.CHAT.get(env.CHAT.idFromName("news:feed")).fetch("https://chat/list");
        const j = await r.json();
        return json({ items: (j.list || []).reverse().map(m => ({ id: m.id, at: m.at, src: m.src, player: m.player, title: m.title, body: m.body, link: m.link })) }, 200, 60);
      }
      if (p === "/api/headlines") return cached(ctx, "headlines", 600, headlines);
      if (p === "/api/news") {
        const q = (url.searchParams.get("q") || "").slice(0, 80);
        const espn = (url.searchParams.get("espn") || "").replace(/[^0-9]/g, "").slice(0, 12);
        if (!q) return json({ error: "Missing player name" }, 400, 0);
        return cached(ctx, "n2/" + espn + "/" + encodeURIComponent(q), 600, () => playerNews(q, espn));
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      return json({ error: "Something went wrong reaching the data source. Try again in a minute." }, 502, 0);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runMinute(env));
    const now = new Date();
    if (now.getUTCHours() === 14 && now.getUTCMinutes() === 17) ctx.waitUntil(healthCheck(env).catch(() => {}));
    if (now.getUTCMinutes() % 2 === 0) ctx.waitUntil(runPlayerNews(env).catch(() => {}));
    ctx.waitUntil(dailyValues(env).catch(() => {}));
  }
};
