import { gemChat } from "./show.js";
import { subKeys } from "./alerts.js";
// More integrations: ESPN Fantasy, MyFantasyLeague, every-sport scores, calendar feed.
const UA = { "User-Agent": "Mozilla/5.0 (SnapCount fantasy dashboard)", "Accept": "application/json" };

function out(data, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": maxAge ? "public, max-age=" + maxAge : "no-store" }
  });
}

/* ---------- ESPN Fantasy ---------- */
// Public leagues work with just the league ID. Private leagues need the espn_s2 and SWID
// cookies from a signed-in browser; the app sends them in headers (never in the URL)
// and we pass them straight to ESPN without storing them.
const ESPN_VIEWS = new Set(["mTeam", "mRoster", "mMatchupScore", "mSettings", "mStatus", "mBoxscore", "kona_player_info", "mPendingTransactions", "mTransactions2"]);
export async function espnRoute(request, url, ctx) {
  const lid = url.searchParams.get("lid") || "", season = url.searchParams.get("season") || "";
  if (!/^\d{1,12}$/.test(lid) || !/^\d{4}$/.test(season)) return out({ error: "Bad ESPN league ID" }, 400);
  const views = (url.searchParams.get("view") || "mTeam").split(",").filter(v => ESPN_VIEWS.has(v));
  const q = new URLSearchParams();
  views.forEach(v => q.append("view", v));
  const wk = url.searchParams.get("wk");
  if (wk && /^\d{1,2}$/.test(wk)) q.set("scoringPeriodId", wk);
  const headers = Object.assign({}, UA);
  const s2 = request.headers.get("x-espn-s2"), swid = request.headers.get("x-espn-swid");
  if (s2 && swid) headers.Cookie = "espn_s2=" + s2.replace(/[;\r\n]/g, "") + "; SWID=" + swid.replace(/[;\r\n]/g, "");
  if (url.searchParams.get("fa") === "1") {
    const slot = url.searchParams.get("slot");
    const f = { players: { filterStatus: { value: ["FREEAGENT", "WAIVERS"] }, limit: 60, sortPercOwned: { sortPriority: 1, sortAsc: false }, filterRanksForScoringPeriodIds: { value: [Number(wk) || 1] } } };
    if (slot && /^\d{1,2}$/.test(slot)) f.players.filterSlotIds = { value: [Number(slot)] };
    headers["X-Fantasy-Filter"] = JSON.stringify(f);
  }
  const target = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/" + season + "/segments/0/leagues/" + lid + "?" + q.toString();
  const go = async () => {
    const r = await fetch(target, { headers, redirect: "manual" });
    if (r.status === 401 || r.status === 403 || (r.status >= 300 && r.status < 400)) return out({ error: "This ESPN league is private. Add your espn_s2 and SWID under Accounts to load it.", private: true }, 401);
    if (r.status === 404) return out({ error: "ESPN couldn’t find league " + lid + " for " + season + "." }, 404);
    if (!r.ok) return out({ error: "ESPN answered " + r.status + "." }, 502);
    const text = await r.text();
    if (text.trim().startsWith("<")) return out({ error: "This ESPN league is private. Add your espn_s2 and SWID under Accounts to load it.", private: true }, 401);
    return new Response(text, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": headers.Cookie ? "private, max-age=30" : "public, max-age=60" } });
  };
  if (headers.Cookie) return go();
  const cache = caches.default, key = new Request("https://snapcount.cache/espn/" + lid + "/" + season + "/" + q.toString() + "/" + (headers["X-Fantasy-Filter"] || ""));
  const hit = await cache.match(key); if (hit) return hit;
  const res = await go();
  if (res.status === 200) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

/* ---------- MyFantasyLeague ---------- */
const MFL_TYPES = new Set(["league", "rosters", "leagueStandings", "liveScoring", "freeAgents", "players", "projectedScores", "transactions", "tradeBait", "playerScores"]);
export async function mflRoute(url, ctx) {
  const type = url.searchParams.get("type") || "", L = url.searchParams.get("L") || "", year = url.searchParams.get("year") || "";
  if (!MFL_TYPES.has(type) || !/^\d{4}$/.test(year) || (type !== "players" && !/^\d{1,8}$/.test(L))) return out({ error: "Bad MFL request" }, 400);
  const q = new URLSearchParams({ TYPE: type, JSON: "1" });
  if (type !== "players") q.set("L", L); else q.set("DETAILS", "0");
  const W = url.searchParams.get("W"); if (W && /^\d{1,2}$/.test(W)) q.set("W", W);
  if (type === "freeAgents" || type === "transactions") { const P = url.searchParams.get("POSITION"); if (P && /^[A-Z+]{1,10}$/.test(P)) q.set("POSITION", P); }
  if (type === "playerScores") q.set("WEEK", "YTD");
  const ttl = type === "players" ? 21600 : type === "liveScoring" ? 45 : 180;
  const target = "https://api.myfantasyleague.com/" + year + "/export?" + q.toString();
  const cache = caches.default, key = new Request("https://snapcount.cache/mfl/" + year + "/" + q.toString());
  const hit = await cache.match(key); if (hit) return hit;
  const r = await fetch(target, { headers: UA });
  if (!r.ok) return out({ error: "MyFantasyLeague answered " + r.status + "." }, 502);
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch (e) { return out({ error: "MyFantasyLeague didn’t return data for league " + L + "." }, 502); }
  if (data.error) return out({ error: "MyFantasyLeague: " + (data.error.$t || data.error) + (/private|login|cookie/i.test(JSON.stringify(data.error)) ? " This league is private." : "") }, 403);
  const res = new Response(JSON.stringify(data), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + ttl } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

/* ---------- every sport ---------- */
export const SPORTS = {
  nfl: ["football/nfl", "NFL"], cfb: ["football/college-football", "College football"],
  nba: ["basketball/nba", "NBA"], ncaam: ["basketball/mens-college-basketball", "Men’s college hoops"], wnba: ["basketball/wnba", "WNBA"], ncaaw: ["basketball/womens-college-basketball", "Women’s college hoops"],
  nhl: ["hockey/nhl", "NHL"], mlb: ["baseball/mlb", "MLB"],
  epl: ["soccer/eng.1", "Premier League"], mls: ["soccer/usa.1", "MLS"], ucl: ["soccer/uefa.champions", "Champions League"], laliga: ["soccer/esp.1", "La Liga"],
  pga: ["golf/pga", "PGA Tour"], f1: ["racing/f1", "Formula 1"], ufc: ["mma/ufc", "UFC"]
};

/* ---------- bet analytics for one game: book prices, $10 payouts, and model chances (ESPN predictor, last-5 scoring) ---------- */
const ncdf = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z * z * z)));
const ninv = p => { // inverse normal (Acklam), enough precision for this
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924], b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857], c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878], d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  p = Math.min(.999, Math.max(.001, p));
  if (p < .02425) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - .02425) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - .5, r = q * q; return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
};
const jsonT = (data, status, ttl) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + (ttl || 0) } });
// Live sportsbook prices (The Odds API, free plan: 500 credits a month; one sport's moneylines = 1 credit).
// Fetched only when someone opens a live game's analytics, shared by everyone for 3 minutes, and paused when credits run low.
async function liveOdds(env, sport) {
  if (!env || !env.ODDS_API_KEY) return { off: "nokey" };
  const cache = typeof caches !== "undefined" ? caches.default : null, key = "https://snapcount.cache/liveodds/" + sport, pauseKey = "https://snapcount.cache/liveodds-pause";
  if (cache) { const p = await cache.match(pauseKey); if (p) return { off: "credits" }; const hit = await cache.match(key); if (hit) return hit.json(); }
  const sk = sport === "cfb" ? "americanfootball_ncaaf" : "americanfootball_nfl";
  const r = await fetch("https://api.the-odds-api.com/v4/sports/" + sk + "/odds?regions=us&markets=h2h&oddsFormat=american&apiKey=" + encodeURIComponent(env.ODDS_API_KEY));
  const left = Number(r.headers.get("x-requests-remaining"));
  if (cache && Number.isFinite(left) && left < 25) await cache.put(pauseKey, new Response("1", { headers: { "cache-control": "public, max-age=21600" } }));
  if (!r.ok) return { off: "error", status: r.status };
  const events = (await r.json()).map(e => ({ home: e.home_team, away: e.away_team, start: e.commence_time, books: (e.bookmakers || []).map(b => { const m = (b.markets || []).find(x => x.key === "h2h"); return m ? { book: b.title, at: b.last_update, prices: Object.fromEntries((m.outcomes || []).map(o => [o.name, o.price])) } : null; }).filter(Boolean) }));
  const out = { events, left: Number.isFinite(left) ? left : null };
  if (cache) await cache.put(key, new Response(JSON.stringify(out), { headers: { "cache-control": "public, max-age=180" } }));
  return out;
}
const nameKey = s => String(s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
export async function betInfoRoute(url, env) {
  const sport = url.searchParams.get("sport") === "cfb" ? "cfb" : "nfl", id = String(url.searchParams.get("id") || "");
  if (!/^\d{5,12}$/.test(id)) return jsonT({ error: "Bad game id" }, 400, 0);
  const lg = sport === "cfb" ? "college-football" : "nfl";
  const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/" + lg + "/summary?event=" + id, { headers: UA });
  if (!r.ok) return jsonT({ error: "ESPN didn’t answer (" + r.status + ")" }, 502, 0);
  const d = await r.json();
  const comp = ((d.header || {}).competitions || [])[0] || {}, cs = comp.competitors || [];
  const H = cs.find(c => c.homeAway === "home") || {}, A = cs.find(c => c.homeAway === "away") || {};
  const tm = c => ({ id: String((c.team || {}).id || ""), abbr: (c.team || {}).abbreviation || "", name: (c.team || {}).displayName || "", short: sport === "nfl" ? ((c.team || {}).name || (c.team || {}).shortDisplayName || "") : ((c.team || {}).shortDisplayName || (c.team || {}).location || "") });
  const home = tm(H), away = tm(A);
  const pc = (d.pickcenter || [])[0] || null;
  const num = x => { const n = Number(x); return Number.isFinite(n) ? n : null; };
  const pr = d.predictor || {}, mh = num((pr.homeTeam || {}).gameProjection), ma = num((pr.awayTeam || {}).gameProjection);
  const sd = sport === "cfb" ? 15.5 : 13.5, sdTot = sport === "cfb" ? 16 : 13;
  // ESPN's predictor gives win chances; turn that into an expected margin so a spread can be checked too.
  let model = null;
  if (mh != null && ma != null && mh + ma > 0) { const ph = mh / (mh + ma); model = { home: Math.round(ph * 1000) / 10, away: Math.round((1 - ph) * 1000) / 10, margin: Math.round(sd * ninv(ph) * 10) / 10 }; }
  // Last five games: points for and against, for a simple scoring projection.
  const l5 = {};
  for (const g of d.lastFiveGames || []) {
    const tid = String((g.team || {}).id || ""), ev = (g.events || []).filter(e => e.homeTeamScore != null);
    if (!ev.length) continue;
    let pf = 0, pa = 0, w = 0;
    const games = ev.map(e => { const atHome = String(e.homeTeamId) === tid, f = +(atHome ? e.homeTeamScore : e.awayTeamScore), a = +(atHome ? e.awayTeamScore : e.homeTeamScore); pf += f; pa += a; if (e.gameResult === "W") w++; return { r: e.gameResult, s: f + "-" + a, opp: ((e.opponent || {}).abbreviation) || "", at: e.atVs || "" }; });
    l5[tid] = { pf: Math.round(pf / ev.length * 10) / 10, pa: Math.round(pa / ev.length * 10) / 10, rec: w + "-" + (ev.length - w), games };
  }
  const lh = l5[home.id], la = l5[away.id];
  const projTotal = lh && la ? Math.round(((lh.pf + la.pa) / 2 + (la.pf + lh.pa) / 2) * 10) / 10 : null;
  const out = { sport, home, away, provider: pc && pc.provider ? pc.provider.name : null, model, l5: { home: lh || null, away: la || null }, projTotal, state: ((comp.status || {}).type || {}).state || "" };
  // Team stats: season averages before the game, this game's numbers once it starts.
  const WANT = { totalPointsPerGame: "Points per game", totalPointsPerGameAllowed: "Points allowed per game", yardsPerGame: "Yards per game", yardsPerGameAllowed: "Yards allowed per game", passingYardsPerGame: "Passing yards per game", rushingYardsPerGame: "Rushing yards per game",
    totalYards: "Total yards", yardsPerPass: "Yards per pass", yardsPerRushAttempt: "Yards per run", turnovers: "Turnovers", thirdDownEff: "Third downs", firstDowns: "First downs", possessionTime: "Time of possession", totalPenaltiesYards: "Penalties" };
  const lower = new Set(["totalPointsPerGameAllowed", "yardsPerGameAllowed", "turnovers", "totalPenaltiesYards"]);
  const statOf = id => { const t = ((d.boxscore || {}).teams || []).find(x => String((x.team || {}).id) === id); const o = {}; ((t && t.statistics) || []).forEach(st => { if (WANT[st.name]) o[st.name] = st.displayValue; }); return o; };
  const sh = statOf(home.id), sa = statOf(away.id);
  out.stats = Object.keys(WANT).filter(k => sh[k] != null && sa[k] != null).map(k => ({ k, label: WANT[k], home: sh[k], away: sa[k], lowerBetter: lower.has(k) }));
  out.records = {}; cs.forEach(c => { const r = (c.record || []).find(x => x.type === "total") || (c.record || [])[0]; if (r) out.records[c.homeAway] = r.summary || r.displayValue; out[c.homeAway].rank = c.rank && c.rank < 99 ? c.rank : null; out[c.homeAway].score = c.score != null ? Number(c.score) : null; });
  // Injuries worth knowing (out or doubtful, top few per team).
  out.injuries = {};
  for (const g of d.injuries || []) { const tid = String((g.team || {}).id || ""), side = tid === home.id ? "home" : tid === away.id ? "away" : null; if (!side) continue;
    out.injuries[side] = (g.injuries || []).filter(i => /out|doubtful|injured reserve/i.test(i.status || "")).slice(0, 6).map(i => ({ name: (i.athlete || {}).displayName || "", pos: ((i.athlete || {}).position || {}).abbreviation || "", status: i.status })); }
  // Live: win-chance history (trimmed to ~80 points), time left, and how the pregame bets look now.
  const st = (comp.status || {}), period = Number(st.period) || 0, clk = String(st.displayClock || "0:00").split(":").map(Number), clockS = (clk[0] || 0) * 60 + (clk[1] || 0);
  const rem = out.state === "in" ? Math.max(0, period <= 4 ? (4 - period) * 900 + clockS : 0) : out.state === "pre" ? 3600 : 0;
  out.secondsLeft = rem; out.period = period; out.clock = st.displayClock || "";
  const wps = (d.winprobability || []).map(x => x.homeWinPercentage).filter(x => x != null);
  if (wps.length) { const step = Math.max(1, Math.ceil(wps.length / 80)); out.wp = wps.filter((_, i) => i % step === 0 || i === wps.length - 1).map(x => Math.round(x * 1000) / 10);
    let big = 0, at = -1; for (let i = 1; i < wps.length; i++) { const dd = Math.abs(wps[i] - wps[i - 1]); if (dd > big) { big = dd; at = i; } } out.bigSwing = Math.round(big * 100); }
  if (pc) {
    const hs = num(pc.spread); // home team's spread, e.g. -3
    out.ml = { home: num((pc.homeTeamOdds || {}).moneyLine), away: num((pc.awayTeamOdds || {}).moneyLine) };
    out.spread = hs == null ? null : { home: hs, away: -hs, homeOdds: num((pc.homeTeamOdds || {}).spreadOdds) || -110, awayOdds: num((pc.awayTeamOdds || {}).spreadOdds) || -110 };
    out.total = num(pc.overUnder) == null ? null : { line: num(pc.overUnder), over: num(pc.overOdds) || -110, under: num(pc.underOdds) || -110 };
    if (model && out.spread) { const pH = ncdf((model.margin + out.spread.home) / sd); out.spread.homeCover = Math.round(pH * 1000) / 10; out.spread.awayCover = Math.round((1 - pH) * 1000) / 10; }
    if (out.state === "in" && rem > 0 && out.home.score != null && out.away.score != null) {
      const live = { margin: out.home.score - out.away.score, pts: out.home.score + out.away.score };
      const lastWp = (d.winprobability || []).slice(-1)[0], ph = lastWp ? lastWp.homeWinPercentage : null;
      const sdr = sd * Math.sqrt(rem / 3600), sdt = sdTot * Math.sqrt(rem / 3600);
      if (ph != null) { const lim = 3 + 14 * rem / 3600, r0 = ph > .005 && ph < .995 ? sdr * ninv(ph) - live.margin : 0, mu = live.margin + Math.max(-lim, Math.min(lim, r0)); live.expMargin = Math.round((mu) * 10) / 10; if (out.spread) { const c = ncdf((mu + out.spread.home) / sdr); live.homeCover = Math.round(c * 1000) / 10; live.awayCover = Math.round((1 - c) * 1000) / 10; } }
      if (out.total) { const expRest = out.total.line * rem / 3600; live.projTotal = Math.round((live.pts + expRest) * 10) / 10; const need = out.total.line - live.pts; const po = ncdf((expRest - need) / Math.max(1, sdt)); live.overChance = Math.round(po * 1000) / 10; live.underChance = Math.round((1 - po) * 1000) / 10; }
      out.live = live;
    }
    if (projTotal != null && out.total) { const po = ncdf((projTotal - out.total.line) / sdTot); out.total.overChance = Math.round(po * 1000) / 10; out.total.underChance = Math.round((1 - po) * 1000) / 10; }
  }
  // During the game: the best live moneyline price for each team across US sportsbooks, next to ESPN's live chance.
  if (out.state === "in") {
    const lo = await liveOdds(env, sport).catch(() => ({ off: "error" }));
    if (lo.off) out.liveOff = lo.off;
    else {
      const hk = nameKey(home.name), ak = nameKey(away.name);
      const ev = (lo.events || []).find(e => nameKey(e.home) === hk && nameKey(e.away) === ak) || (lo.events || []).find(e => (nameKey(e.home).includes(nameKey(home.short)) || hk.includes(nameKey(e.home))) && (nameKey(e.away).includes(nameKey(away.short)) || ak.includes(nameKey(e.away))));
      if (ev && ev.books.length) {
        const best = nm => { let b = null; for (const x of ev.books) { const pr = x.prices[nm]; if (pr != null && (!b || pr > b.price)) b = { price: pr, book: x.book, at: x.at }; } return b; };
        out.livePrices = { home: best(ev.home), away: best(ev.away), books: ev.books.length };
        const lastWp = (d.winprobability || []).slice(-1)[0];
        if (lastWp) out.livePrices.espn = { home: Math.round(lastWp.homeWinPercentage * 1000) / 10, away: Math.round((1 - lastWp.homeWinPercentage) * 1000) / 10 };
      } else out.liveOff = "nogame";
    }
  }
  return jsonT(out, 200, out.state === "in" ? 60 : 300);
}


/* ---------- Greg's upset pick of the week: the underdog the analytics give the best real shot ---------- */
// An underdog (moneyline +110 to +450) that ESPN's predictor gives at least a 40% chance, and at least 5 points more
// than the price implies. Re-checked every 6 hours until its game starts, then locked; results are kept for a season record.
/* ---------- Greg's upset pick for the other sports ---------- */
// Basketball (NBA, WNBA, college): ESPN's matchup predictor. Hockey and baseball: a Pythagorean rating from each team's
// goals or runs for and against (pulled toward average early in the season) plus home ice/field. Soccer: a Poisson
// model of goals from each side's scoring and conceding, so a draw counts as a loss for the pick. Daily for US sports,
// by matchday for soccer. Same rule as football: an underdog the model gives a real shot, well above the price.
const UPSET_OTHER = {
  nba: { m: "pred", the: 1 }, wnba: { m: "pred", the: 1 }, ncaam: { m: "pred" }, ncaaw: { m: "pred" },
  nhl: { m: "pyth", k: 2.0, K: 12, hfa: 0.10, the: 1, unit: "Goal" }, mlb: { m: "pyth", k: 1.83, K: 25, hfa: 0.15, the: 1, unit: "Run" },
  epl: { m: "pois" }, mls: { m: "pois" }, ucl: { m: "pois" }, laliga: { m: "pois" }
};
export const UPSET_SPORTS = ["nfl", "cfb"].concat(Object.keys(UPSET_OTHER));
// v2 rules (Dec 2026), after a 1-3 start: blend every model 50/50 with the market price (bookmaker cut removed),
// cap underdogs at +250 (+400 soccer), skip a dog the market has been moving against, skip a football dog missing its QB.
// v3: aim for winnable games. Short underdogs only (+100 to +200, soccer to +300), at least a 45% win chance
// after the blend (33% soccer), ranked by win chance first, and the next three qualifiers shown as "also worth a look".
const UPSET_V = 3, UPSET_EDGE = 3.5, UPSET_MIN = 45, UPSET_MIN_SOCCER = 33;
// drift: how far the price has moved since it opened, in win-chance points (positive = moved against the dog).
const upsetScore = (model, edge, drift) => model * model * edge * (drift < -3 ? 1.15 : 1);
// "Also worth a look": short dogs the analytics rate at least slightly above their price (edge 1+), most likely winners first.
const moreOf = (q, best) => q.filter(x => x !== best).sort((a, b) => b.model - a.model).slice(0, 4).map(x => ({ team: x.team, opp: x.opp, home: x.home, odds: x.odds, model: x.model, implied: x.implied, date: x.date, gameId: x.gameId, the: x.the }));
const impP = n => n < 0 ? -n / (-n + 100) : 100 / (n + 100);
const noVig = (ml, sd, draw) => impP(ml[sd]) / (impP(ml.home) + impP(ml.away) + (draw && ml.draw != null ? impP(ml.draw) : 0)) * 100;
const etDay = (t = Date.now()) => new Date(t).toLocaleString("en-CA", { timeZone: "America/New_York" }).slice(0, 10).replace(/-/g, "");
function parseEvents(j) {
  return (j.events || []).map(e => {
    const c = (e.competitions || [])[0] || {}, st = ((c.status || e.status || {}).type) || {}, o = (c.odds || [])[0] || {};
    const side = k => { const x = (c.competitors || []).find(t => t.homeAway === k) || {}, t = x.team || {}; return { id: String(t.id || ""), abbr: t.abbreviation || "", name: t.shortDisplayName || t.displayName || "", full: t.displayName || "", score: x.score, rec: ((x.records || [])[0] || {}).summary || "" }; };
    const ml = k => { const m = o.moneyline && o.moneyline[k]; const v = (m && ((m.close || {}).odds || (m.open || {}).odds)) || (k === "draw" ? (o.drawOdds || {}).moneyLine : (o[k + "TeamOdds"] || {}).moneyLine); const n = Number(String(v == null ? "" : v).replace(/^\+/, "")); return Number.isFinite(n) && Math.abs(n) >= 100 ? n : null; };
    const mo = k => { const m = o.moneyline && o.moneyline[k]; const n = Number(String(((m || {}).open || {}).odds || "").replace(/^\+/, "")); return m && Number.isFinite(n) && Math.abs(n) >= 100 ? n : null; };
    return { id: String(e.id), date: e.date, state: st.state || "pre", detail: st.shortDetail || st.detail || "", neutral: !!c.neutralSite, home: side("home"), away: side("away"), ml: { home: ml("home"), away: ml("away"), draw: ml("draw") }, mlo: { home: mo("home"), away: mo("away") }, spread: Number.isFinite(Number(o.spread)) && o.spread !== "" && o.spread != null ? Number(o.spread) : null };
  });
}
async function standingsMap(path) {
  const j = await fetch("https://site.api.espn.com/apis/v2/sports/" + path + "/standings", { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null);
  const m = {}; const walk = n => { if (!n) return; ((n.standings || {}).entries || []).forEach(x => { const s = {}; (x.stats || []).forEach(t => { if (t.name) s[t.name] = t.value; }); m[String((x.team || {}).id)] = { gp: s.gamesPlayed || 0, pf: s.pointsFor || 0, pa: s.pointsAgainst || 0 }; }); (n.children || []).forEach(walk); };
  walk(j); return m;
}
const logit = p => Math.log(p / (1 - p)), sigm = x => 1 / (1 + Math.exp(-x));
function poisProbs(lh, la) { const f = (l, k) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; }; let h = 0, d = 0, a = 0; for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { const p = f(lh, i) * f(la, j); if (i > j) h += p; else if (i === j) d += p; else a += p; } return { home: h, draw: d, away: a }; }

async function upsetOther(url, env, sport) {
  const cfg = UPSET_OTHER[sport], sp = SPORTS[sport], soccer = cfg.m === "pois";
  const day = etDay();
  const q = soccer ? "" : "?dates=" + day + "&limit=300" + (sport === "ncaam" || sport === "ncaaw" ? "&groups=50" : "");
  const j = await fetch("https://site.api.espn.com/apis/site/v2/sports/" + sp[0] + "/scoreboard" + q, { headers: UA }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
  const evs = parseEvents(j), season = ((j.season || ((j.leagues || [])[0] || {}).season) || {}).year || new Date().getFullYear();
  const period = soccer ? (evs.map(e => e.date).sort()[0] || "").slice(0, 10).replace(/-/g, "") || day : day;
  const key = "upset:" + sport + ":" + period, histKey = "upset:hist:" + sport + ":" + season, kv = env && env.SNAP;
  let pick = kv ? await kv.get(key, "json") : null;
  const gameOf = id => evs.find(g => g.id === String(id));
  const pg = pick && gameOf(pick.gameId);
  const locked = pick && (pick.locked || (pg && pg.state !== "pre"));
  if (!locked && (!pick || pick.v !== UPSET_V || Date.now() - pick.at > 3 * 3600e3)) {
    const lo = 100, hi = soccer ? 300 : 200;
    let cands = evs.filter(g => g.state === "pre" && g.ml.home != null && g.ml.away != null && (!soccer || g.ml.draw != null))
      .flatMap(g => ["home", "away"].filter(sd => g.ml[sd] >= lo && g.ml[sd] <= hi && g.ml[sd] > g.ml[sd === "home" ? "away" : "home"]).map(sd => ({ g, sd })));
    let best = null; const quals = [];
    const consider = (c, model, extra) => {
      const odds = c.g.ml[c.sd], implied = 100 / (odds + 100) * 100, edge = model - implied, open = c.g.mlo && c.g.mlo[c.sd], drift = open != null ? (impP(open) - impP(odds)) * 100 : 0;
      if (drift > 3.5) return; // the market has been moving against this underdog
      if (model < (soccer ? UPSET_MIN_SOCCER : UPSET_MIN) || edge < 1) return;
      if (open != null && drift < -3) extra.reasons = (extra.reasons || []).concat(["The line has moved their way: opened " + (open > 0 ? "+" : "") + open + ", now +" + odds + "."]);
      const score = upsetScore(model, edge, drift);
      const me = c.g[c.sd], op = c.g[c.sd === "home" ? "away" : "home"];
      const q = Object.assign({ score, gameId: c.g.id, side: c.sd, team: me.name, teamFull: me.full, abbr: me.abbr, opp: op.name, oppAbbr: op.abbr, home: c.sd === "home", odds, implied: Math.round(implied * 10) / 10, model: Math.round(model * 10) / 10,
        spread: soccer || c.g.spread == null ? null : (c.sd === "home" ? c.g.spread : -c.g.spread), date: c.g.date, the: !!cfg.the, soccer, draw: soccer ? c.g.ml.draw : null }, extra);
      quals.push(q); if (edge >= UPSET_EDGE && (!best || score > best.score)) best = q;
    };
    if (cfg.m === "pred") {
      cands = cands.sort((a, b) => a.g.ml[a.sd] - b.g.ml[b.sd]).slice(0, 14);
      for (const c of cands) {
        const d = await fetch("https://site.api.espn.com/apis/site/v2/sports/" + sp[0] + "/summary?event=" + c.g.id, { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null);
        const pr = (d && d.predictor) || {}, ph = Number((pr.homeTeam || {}).gameProjection), pa = Number((pr.awayTeam || {}).gameProjection);
        if (!Number.isFinite(ph) || !Number.isFinite(pa) || ph + pa <= 0) continue;
        const model = (c.sd === "home" ? ph : pa) / (ph + pa) * 100, meId = c.g[c.sd].id, opId = c.g[c.sd === "home" ? "away" : "home"].id, reasons = [];
        const inj = tid => ((((d.injuries || []).find(x => String((x.team || {}).id) === tid)) || {}).injuries || []).filter(i => /^out$/i.test(i.status || "")).map(i => (i.athlete || {}).displayName).filter(Boolean);
        const oi = inj(opId), mi = inj(meId);
        if (oi.length && oi.length > mi.length) reasons.push(c.g[c.sd === "home" ? "away" : "home"].name + " are without " + oi.slice(0, 3).join(", ") + (oi.length > 3 ? " and " + (oi.length - 3) + " more" : "") + ".");
        const l5 = {}; (d.lastFiveGames || []).forEach(g => { const ev = (g.events || []).filter(x => x.gameResult); l5[String((g.team || {}).id)] = ev.filter(x => x.gameResult === "W").length + "-" + ev.filter(x => x.gameResult !== "W").length; });
        if (l5[meId] && l5[opId] && +l5[meId].split("-")[0] > +l5[opId].split("-")[0]) reasons.push("Last five: " + c.g[c.sd].name + " " + l5[meId] + ", " + c.g[c.sd === "home" ? "away" : "home"].name + " " + l5[opId] + ".");
        consider(c, 0.5 * model + 0.5 * noVig(c.g.ml, c.sd), { reasons, src: "ESPN’s matchup predictor, blended with the market" });
      }
    } else {
      const S = await standingsMap(sp[0]);
      const all = Object.values(S).filter(x => x.gp > 0), G = all.reduce((t, x) => t + x.pf, 0) / Math.max(1, all.reduce((t, x) => t + x.gp, 0));
      for (const c of cands) {
        const H = S[c.g.home.id], A = S[c.g.away.id]; if (!H || !A || !H.gp || !A.gp || !G) continue;
        const me = c.sd === "home" ? H : A, op = c.sd === "home" ? A : H, meN = c.g[c.sd].name, opN = c.g[c.sd === "home" ? "away" : "home"].name;
        let model, reasons = [];
        if (cfg.m === "pyth") {
          const r = t => { const p = Math.pow(t.pf, cfg.k) / (Math.pow(t.pf, cfg.k) + Math.pow(t.pa, cfg.k) || 1); return (p * t.gp + 0.5 * cfg.K) / (t.gp + cfg.K); };
          const a = r(H), b = r(A), ph0 = (a - a * b) / (a + b - 2 * a * b), ph = sigm(logit(Math.min(.97, Math.max(.03, ph0))) + (c.g.neutral ? 0 : cfg.hfa));
          model = (c.sd === "home" ? ph : 1 - ph) * 100;
          const df = t => Math.round(t.pf - t.pa), sg = x => (x > 0 ? "+" : "") + x;
          if (df(me) > df(op)) reasons.push(cfg.unit + " differential this season: " + meN + " " + sg(df(me)) + ", " + opN + " " + sg(df(op)) + ".");
          else reasons.push(meN + " " + (me.pf / me.gp).toFixed(1) + " " + cfg.unit.toLowerCase() + "s scored and " + (me.pa / me.gp).toFixed(1) + " allowed a game; " + opN + " " + (op.pf / op.gp).toFixed(1) + " and " + (op.pa / op.gp).toFixed(1) + ".");
        } else {
          const K = 8, att = t => (t.pf + G * K) / (t.gp + K) / G, def = t => (t.pa + G * K) / (t.gp + K) / G, hf = c.g.neutral ? 1 : 1.1;
          const P = poisProbs(G * hf * att(H) * def(A), G / hf * att(A) * def(H));
          model = P[c.sd] * 100;
          reasons.push(meN + " score " + (me.pf / me.gp).toFixed(1) + " and concede " + (me.pa / me.gp).toFixed(1) + " a game; " + opN + " " + (op.pf / op.gp).toFixed(1) + " and " + (op.pa / op.gp).toFixed(1) + ".");
          reasons.push("The model has the draw at " + Math.round(P.draw * 100) + "%. A draw loses this bet.");
        }
        // Half model, half market (with the bookmaker's cut removed): season numbers alone overrate small samples.
        const imp = n => n < 0 ? -n / (-n + 100) : 100 / (n + 100), mk = imp(c.g.ml[c.sd]) / (imp(c.g.ml.home) + imp(c.g.ml.away) + (soccer ? imp(c.g.ml.draw) : 0)) * 100;
        model = 0.5 * model + 0.5 * mk;
        consider(c, model, { reasons, src: cfg.m === "pyth" ? "Snap Count’s season-scoring model" : "Snap Count’s goals model" });
      }
    }
    if (best) { const more = moreOf(quals, best); delete best.score; pick = Object.assign(best, { at: Date.now(), period, season, v: UPSET_V, more }); }
    else pick = { none: true, at: Date.now(), period, season, v: UPSET_V, more: moreOf(quals, null) };
    if (kv) await kv.put(key, JSON.stringify(pick), { expirationTtl: 60 * 86400 });
  }
  let hist = kv ? (await kv.get(histKey, "json")) || [] : [];
  if (pick && !pick.none) {
    let g = gameOf(pick.gameId);
    if (!g) { const d = await fetch("https://site.api.espn.com/apis/site/v2/sports/" + sp[0] + "/summary?event=" + pick.gameId, { headers: UA }).then(r => r.ok ? r.json() : null).catch(() => null); const cp = d && ((d.header || {}).competitions || [])[0]; if (cp) { const s = k => ({ score: ((cp.competitors || []).find(x => x.homeAway === k) || {}).score }); g = { state: (((cp.status || {}).type) || {}).state, detail: (((cp.status || {}).type) || {}).shortDetail || "", home: s("home"), away: s("away") }; } }
    if (g) { const me = pick.side === "home" ? g.home : g.away, op = pick.side === "home" ? g.away : g.home; pick.status = { state: g.state, detail: g.detail, me: me && me.score, op: op && op.score }; if (g.state !== "pre" && !pick.locked && kv) { pick.locked = true; await kv.put(key, JSON.stringify(pick), { expirationTtl: 60 * 86400 }); } }
    if (pick.status && pick.status.state === "post" && !hist.find(x => x.key === key)) {
      const won = Number(pick.status.me) > Number(pick.status.op);
      hist = hist.concat([{ key, team: pick.team, opp: pick.opp, odds: pick.odds, won, score: pick.status.me + "-" + pick.status.op }]);
      if (kv) await kv.put(histKey, JSON.stringify(hist), { expirationTtl: 400 * 86400 });
    }
  }
  const w = hist.filter(x => x.won).length, profit = hist.reduce((t, x) => t + (x.won ? 10 * x.odds / 100 : -10), 0);
  return jsonT({ sport, period: soccer ? "matchday" : "day", games: evs.length, pick, record: { w, l: hist.length - w, profit: Math.round(profit * 100) / 100, recent: hist.slice(-5) } }, 200, 600);
}

export async function upsetRoute(url, env) {
  const req = url.searchParams.get("sport") || "nfl";
  if (UPSET_OTHER[req]) return upsetOther(url, env, req);
  const sport = req === "cfb" ? "cfb" : "nfl", lg = sport === "cfb" ? "college-football" : "nfl";
  const sb = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/" + lg + "/scoreboard" + (sport === "cfb" ? "?groups=80&limit=300" : ""), { headers: UA }).then(r => r.json());
  const season = (sb.season || {}).year || "", week = (sb.week || {}).number || "", key = "upset:" + sport + ":" + season + ":" + week, histKey = "upset:hist:" + sport + ":" + season;
  const kv = env && env.SNAP;
  let pick = kv ? await kv.get(key, "json") : null;
  const games = await (await scoresRoute(new URL("https://x/api/scores?sport=" + sport))).json();
  const gameOf = id => (games.games || []).find(g => String(g.id) === String(id));
  const pg = pick && gameOf(pick.gameId);
  const locked = pick && (pick.locked || (pg && pg.state !== "pre"));
  if (!locked && (!pick || pick.v !== UPSET_V || Date.now() - pick.at > 6 * 3600e3)) {
    const cands = (games.games || []).filter(g => g.state === "pre" && g.ml && g.ml.home != null && g.ml.away != null)
      .flatMap(g => ["home", "away"].filter(sd => g.ml[sd] >= 100 && g.ml[sd] <= 200).map(sd => ({ g, sd })))
      .sort((a, b) => a.g.ml[a.sd] - b.g.ml[b.sd]).slice(0, sport === "cfb" ? 18 : 16);
    let best = null; const quals = [];
    for (const c of cands) {
      let info; try { info = await (await betInfoRoute(new URL("https://x/api/betinfo?sport=" + sport + "&id=" + c.g.id), env)).json(); } catch (e) { continue; }
      if (!info.model || !info.ml || info.ml[c.sd] == null) continue;
      if (info.ml.home == null || info.ml.away == null) continue;
      if (((info.injuries || {})[c.sd] || []).some(i => i.pos === "QB")) continue; // the model can lag a starting QB being out
      const odds = info.ml[c.sd], implied = 100 / (odds + 100) * 100, raw = info.model[c.sd], model = 0.5 * raw + 0.5 * noVig(info.ml, c.sd), edge = model - implied;
      const open = c.g.mlo && c.g.mlo[c.sd], drift = open != null ? (impP(open) - impP(odds)) * 100 : 0;
      if (drift > 3.5) continue; // the market has been moving against this underdog
      if (model < UPSET_MIN || edge < 1) continue;
      const score = upsetScore(model, edge, drift);
      {
        const me = info[c.sd], op = info[c.sd === "home" ? "away" : "home"];
        const q = { score, the: sport === "nfl", gameId: String(c.g.id), side: c.sd, team: me.short || me.name, teamFull: me.name, abbr: me.abbr, opp: op.short || op.name, oppAbbr: op.abbr, home: c.sd === "home", odds, implied: Math.round(implied * 10) / 10, model: Math.round(model * 10) / 10,
          spread: info.spread ? info.spread[c.sd] : null, stats: info.stats, l5: info.l5 ? { me: info.l5[c.sd], op: info.l5[c.sd === "home" ? "away" : "home"] } : null, injuriesOpp: (info.injuries || {})[c.sd === "home" ? "away" : "home"] || [], injuriesMe: (info.injuries || {})[c.sd] || [], date: c.g.date,
          reasons: open != null && drift < -3 ? ["The line has moved their way: opened " + (open > 0 ? "+" : "") + open + ", now +" + odds + "."] : [] };
        quals.push(q); if (edge >= UPSET_EDGE && (!best || score > best.score)) best = q;
      }
    }
    if (best) { const more = moreOf(quals, best); delete best.score; pick = Object.assign(best, { at: Date.now(), week, season, v: UPSET_V, more }); }
    else pick = { none: true, at: Date.now(), week, season, v: UPSET_V, more: moreOf(quals, null) };
    if (kv) await kv.put(key, JSON.stringify(pick), { expirationTtl: 60 * 86400 });
  }
  // How it's going, and the season record once games are final.
  let hist = kv ? (await kv.get(histKey, "json")) || [] : [];
  if (pick && !pick.none) {
    const g = gameOf(pick.gameId);
    if (g) { const me = pick.side === "home" ? g.home : g.away, op = pick.side === "home" ? g.away : g.home; pick.status = { state: g.state, detail: g.detail, me: me && me.score, op: op && op.score }; if (g.state !== "pre" && !pick.locked && kv) { pick.locked = true; await kv.put(key, JSON.stringify(pick), { expirationTtl: 60 * 86400 }); } }
    if (pick.status && pick.status.state === "post" && !hist.find(x => x.key === key)) {
      const won = Number(pick.status.me) > Number(pick.status.op);
      hist = hist.concat([{ key, week, team: pick.team, opp: pick.opp, odds: pick.odds, won, score: pick.status.me + "-" + pick.status.op }]);
      if (kv) await kv.put(histKey, JSON.stringify(hist), { expirationTtl: 400 * 86400 });
    }
  }
  const w = hist.filter(x => x.won).length, profit = hist.reduce((t, x) => t + (x.won ? 10 * x.odds / 100 : -10), 0);
  return jsonT({ sport, period: "week", week, pick, record: { w, l: hist.length - w, profit: Math.round(profit * 100) / 100, recent: hist.slice(-5) } }, 200, 600);
}

export async function scoresRoute(url) {
  const s = url.searchParams.get("sport") || "nfl";
  const sp = SPORTS[s]; if (!sp) return out({ error: "Unknown sport" }, 400);
  const d = url.searchParams.get("date");
  const q = new URLSearchParams({ limit: "200" });
  if (d && /^\d{8}$/.test(d)) q.set("dates", d);
  if (s === "cfb" && !d) q.set("groups", /^(80|81)$/.test(url.searchParams.get("grp") || "") ? url.searchParams.get("grp") : "80");
  if ((s === "ncaam" || s === "ncaaw") && !d) q.set("groups", "50");
  const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/" + sp[0] + "/scoreboard?" + q.toString(), { headers: UA });
  if (!r.ok) return out({ error: sp[1] + " scores unavailable (" + r.status + ")" }, 502);
  const j = await r.json();
  const individual = s === "pga" || s === "f1" || s === "ufc";
  const games = (j.events || []).map(e => {
    const c = (e.competitions || [])[0] || {};
    const st = (c.status || e.status || {}).type || {};
    const base = { id: e.id, name: e.shortName || e.name, date: e.date, state: st.state || "pre", detail: st.shortDetail || st.detail || "", link: ((e.links || []).find(l => (l.rel || []).includes("summary")) || (e.links || [])[0] || {}).href || "",
      tv: ((c.broadcasts || []).flatMap(b => b.names || []))[0] || "", venue: (c.venue || {}).fullName || "" };
    if (individual) {
      const comps = (e.competitions || []).length > 1 ? (e.competitions.find(x => ((x.status || {}).type || {}).state === "in") || e.competitions[0]) : c;
      const top = (comps.competitors || []).slice().sort((a, b) => (a.order || a.sortOrder || 99) - (b.order || b.sortOrder || 99)).slice(0, 5)
        .map(x => ({ name: (x.athlete || {}).displayName || (x.team || {}).displayName || "", score: x.score && typeof x.score === "object" ? x.score.displayValue : x.score || "", winner: !!x.winner }));
      return Object.assign(base, { title: e.name, top });
    }
    const side = k => {
      const x = (c.competitors || []).find(t => t.homeAway === k) || {}, t = x.team || {};
      return { id: t.id || "", abbr: t.abbreviation || "", name: t.shortDisplayName || t.displayName || "", logo: t.logo || "", score: x.score || "", rank: (x.curatedRank || {}).current < 99 ? x.curatedRank.current : null,
        rec: ((x.records || [])[0] || {}).summary || "", winner: !!x.winner, color: t.color || "" };
    };
    const odds = (c.odds || [])[0] || {};
    // Win chances: live games use ESPN's in-game win probability; before kickoff, the sportsbook moneyline with the house cut removed.
    const mlOf = k => { const m = odds.moneyline && odds.moneyline[k]; const v = (m && ((m.close || {}).odds || (m.open || {}).odds)) || ((odds[k + "TeamOdds"] || {}).moneyLine); const n = Number(String(v || "").replace(/^\+/, "")); return Number.isFinite(n) && Math.abs(n) >= 100 ? n : null; };
    const imp = n => n == null ? null : n < 0 ? -n / (-n + 100) : 100 / (n + 100);
    const mh = mlOf("home"), ma = mlOf("away");
    const moOf = k => { const m = odds.moneyline && odds.moneyline[k]; const n = Number(String(((m || {}).open || {}).odds || "").replace(/^\+/, "")); return m && Number.isFinite(n) && Math.abs(n) >= 100 ? n : null; };
    let wp = null;
    const lp = c.situation && c.situation.lastPlay && c.situation.lastPlay.probability;
    if (st.state === "in" && lp && lp.homeWinPercentage != null) wp = { home: Math.round(lp.homeWinPercentage * 100), src: "live" };
    else if (st.state === "pre" && mh != null && ma != null) { const h = imp(mh), a = imp(ma); wp = { home: Math.round(h / (h + a) * 100), src: "odds" }; }
    if (wp) wp.away = 100 - wp.home;
    return Object.assign(base, { away: side("away"), home: side("home"), line: odds.details || "", ou: odds.overUnder || null, ml: mh != null || ma != null ? { home: mh, away: ma } : null, mlo: { home: moOf("home"), away: moOf("away") }, wp, sit: c.situation ? { down: c.situation.shortDownDistanceText || "", poss: c.situation.possession || "", rz: !!c.situation.isRedZone, last: (c.situation.lastPlay || {}).text || "" } : null });
  });
  return out({ sport: s, label: sp[1], day: (j.day || {}).date || "", games }, 200, 30);
}

/* ---------- calendar feed (.ics) ---------- */
// t=KC~Patrick Mahomes|Travis Kelce;BUF~Josh Allen  → every game those teams play, with your players in the title.
function icsEsc(s) { return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function icsDate(d) { return new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); }
function ymd(d) { return d.toISOString().slice(0, 10).replace(/-/g, ""); }
export async function calendarRoute(url) {
  const map = {};
  (url.searchParams.get("t") || "").split(";").slice(0, 40).forEach(part => {
    const [team, names] = part.split("~");
    if (/^[A-Z]{2,4}$/.test(team || "")) map[team] = (names || "").split("|").map(n => n.slice(0, 40)).filter(Boolean).slice(0, 20);
  });
  const title = (url.searchParams.get("n") || "Snap Count: my players").slice(0, 60);
  const now = new Date();
  const base = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
  const cur = await fetch(base, { headers: UA }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
  const wk = (cur.week || {}).number || 1, yr = (cur.season || {}).year || now.getUTCFullYear(), type = (cur.season || {}).type || 2;
  let events = (cur.events || []).slice();
  if (type === 2) {
    const more = await Promise.all(Array.from({ length: Math.min(18, wk + 9) - wk }, (_, i) => fetch(base + "?dates=" + yr + "&seasontype=2&week=" + (wk + 1 + i), { headers: UA }).then(r => r.ok ? r.json() : {}).catch(() => ({}))));
    more.forEach(m => events = events.concat(m.events || []));
  }
  const j = { events };
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Snap Count//Fantasy//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:" + icsEsc(title), "X-PUBLISHED-TTL:PT6H", "REFRESH-INTERVAL;VALUE=DURATION:PT6H"];
  const stamp = icsDate(now);
  for (const e of j.events || []) {
    const c = (e.competitions || [])[0] || {};
    const teams = (c.competitors || []).map(x => (x.team || {}).abbreviation);
    const mine = teams.flatMap(t => map[t] || []);
    if (!teams.some(t => map[t])) continue;
    const start = new Date(e.date); if (isNaN(start)) continue;
    const end = new Date(start.getTime() + 195 * 60000);
    const tv = ((c.broadcasts || []).flatMap(b => b.names || []))[0] || "";
    const odds = (c.odds || [])[0] || {};
    const st = ((c.status || {}).type || {});
    const desc = (mine.length ? "Your players: " + mine.join(", ") + "\n" : "") + (tv ? "TV: " + tv + "\n" : "") + (odds.details ? "Line: " + odds.details + (odds.overUnder ? ", O/U " + odds.overUnder : "") + "\n" : "") + (st.state === "post" ? "Final: " + st.shortDetail + "\n" : "") + "Open Snap Count to set your lineup.";
    lines.push("BEGIN:VEVENT", "UID:snapcount-" + e.id + "@snapcount", "DTSTAMP:" + stamp, "DTSTART:" + icsDate(start), "DTEND:" + icsDate(end),
      "SUMMARY:" + icsEsc((e.shortName || e.name) + (mine.length ? " · " + (mine.length > 3 ? mine.slice(0, 3).join(", ") + " +" + (mine.length - 3) : mine.join(", ")) : "")),
      "DESCRIPTION:" + icsEsc(desc), "LOCATION:" + icsEsc(((c.venue || {}).fullName) || ""), "URL:" + url.origin + "/", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  const body = lines.map(l => { let s = "", x = l; while (x.length > 74) { s += x.slice(0, 74) + "\r\n "; x = x.slice(74); } return s + x; }).join("\r\n") + "\r\n";
  return new Response(body, { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "public, max-age=21600", "content-disposition": "inline; filename=snapcount.ics" } });
}

/* ---------- alert destinations: Discord, Slack, Teams, ntfy, Pushover-style webhooks ---------- */
export function hookKind(u) {
  if (/^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\//.test(u)) return "discord";
  if (/^https:\/\/hooks\.slack\.com\//.test(u)) return "slack";
  if (/^https:\/\/[^/]+\.webhook\.office\.com\/|^https:\/\/[^/]+\.logic\.azure\.com\//.test(u)) return "teams";
  if (/^https:\/\/ntfy\.sh\/[A-Za-z0-9_-]{1,64}$/.test(u)) return "ntfy";
  if (/^https:\/\/api\.telegram\.org\/bot[0-9]+:[A-Za-z0-9_-]+\/sendMessage\?chat_id=-?[0-9]+$/.test(u)) return "telegram";
  if (/^https:\/\/(maker\.ifttt\.com|hooks\.zapier\.com|hook\.[a-z0-9]+\.make\.com|[a-z0-9-]+\.pipedream\.net)\//.test(u)) return "generic";
  return null;
}
export async function sendHook(u, items, origin) {
  const kind = hookKind(u); if (!kind || !items.length) return 0;
  const list = items.slice(0, 8);
  const txt = a => String(a.full || a.body || "");
  const plain = list.map(a => "• " + a.title + " — " + txt(a) + (a.url ? " " + a.url : "")).join("\n");
  let init;
  if (kind === "discord") init = { body: JSON.stringify({ username: "Snap Count", embeds: list.map(a => ({ title: a.title.slice(0, 250), description: txt(a).slice(0, 4000), url: a.url || origin + "/", color: 0xff7a3d })) }) };
  else if (kind === "slack") init = { body: JSON.stringify({ text: list.map(a => "*" + a.title + "*\n" + txt(a) + (a.url ? "\n<" + a.url + "|Read more>" : "")).join("\n\n") }) };
  else if (kind === "teams") init = { body: JSON.stringify({ text: list.map(a => "**" + a.title + "**  \n" + txt(a).replace(/\n/g, "  \n")).join("\n\n") }) };
  else if (kind === "telegram") init = { body: JSON.stringify({ text: plain.slice(0, 4000), disable_web_page_preview: true }) };
  else if (kind === "ntfy") return (await fetch(u, { method: "POST", headers: { Title: list.length === 1 ? list[0].title.replace(/[^\x20-\x7e]/g, "") : "Snap Count: " + list.length + " alerts", Tags: "football", Click: list[0].url || origin + "/" }, body: list.length === 1 ? txt(list[0]) : plain })).status;
  else init = { body: JSON.stringify({ value1: list[0].title, value2: txt(list[0]), value3: list[0].url || origin + "/", alerts: list }) };
  const r = await fetch(u, Object.assign({ method: "POST", headers: { "content-type": "application/json" } }, init));
  return r.status;
}

/* ---------- shared roster readers (used by alerts to know who’s a free agent) ---------- */
const nrm = s => String(s || "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/[^a-z]/g, "");
export const ESPN_POS = { 1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "DEF" };
export const MFL_POS = { QB: "QB", RB: "RB", WR: "WR", TE: "TE", PK: "K", Def: "DEF", DEF: "DEF" };
export const mflName = n => { const m = String(n || "").split(", "); return m.length === 2 ? m[1] + " " + m[0] : String(n || ""); };
const arr = x => x == null ? [] : Array.isArray(x) ? x : [x];
function season() { const d = new Date(); return d.getUTCMonth() < 2 ? d.getUTCFullYear() - 1 : d.getUTCFullYear(); }
export async function espnLeagueTaken(L) {
  try {
    const r = await fetch("https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/" + (L.season || season()) + "/segments/0/leagues/" + L.id + "?view=mRoster", { headers: UA, redirect: "manual" });
    if (!r.ok) return null;
    const j = await r.json(), set = new Set();
    for (const t of j.teams || []) for (const e of ((t.roster || {}).entries || [])) { const p = (e.playerPoolEntry || {}).player || {}; set.add("nm:" + nrm(p.fullName) + "|" + (ESPN_POS[p.defaultPositionId] || "")); }
    return set;
  } catch (e) { return null; }
}
async function mflPlayers(year) {
  const cache = caches.default, key = new Request("https://snapcount.cache/mflplayers/" + year);
  const hit = await cache.match(key); if (hit) return hit.json();
  const r = await fetch("https://api.myfantasyleague.com/" + year + "/export?TYPE=players&DETAILS=0&JSON=1", { headers: UA });
  if (!r.ok) return {};
  const j = await r.json(), m = {};
  for (const p of arr((j.players || {}).player)) m[p.id] = [mflName(p.name), MFL_POS[p.position] || p.position, p.team];
  await cache.put(key, new Response(JSON.stringify(m), { headers: { "cache-control": "public, max-age=21600" } }));
  return m;
}
export async function mflLeagueTaken(L) {
  try {
    const year = L.season || season();
    const [r, pl] = await Promise.all([fetch("https://api.myfantasyleague.com/" + year + "/export?TYPE=rosters&JSON=1&L=" + L.id, { headers: UA }), mflPlayers(year)]);
    if (!r.ok) return null;
    const j = await r.json(), set = new Set();
    for (const f of arr((j.rosters || {}).franchise)) for (const p of arr(f.player)) { const q = pl[p.id]; if (q) set.add("nm:" + nrm(q[0]) + "|" + q[1]); }
    return set;
  } catch (e) { return null; }
}

/* ---------- AI coach (Cloudflare Workers AI, free tier) ---------- */
const COACH_MODELS = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/meta/llama-3.1-8b-instruct-fp8"]; // the older 8B ids were retired by Cloudflare on 2026-05-30
const COACH_SYS = `You are Snap Count Coach, a sharp, confident fantasy football analyst inside the Snap Count app.
You get a LEAGUE DATA block with the user's real roster, projections, injuries, opponent, standings, free agents and trade values. Treat it as the truth.
Rules:
- Base every recommendation on LEAGUE DATA. Name specific players and numbers from it (projections, values, records).
- If LEAGUE DATA has an NFL DEPTH CHARTS block, use it to answer questions about an NFL team's starters, backups or depth (say who's first, second, third; note injuries and who has each player in the league).
- Never invent players, stats, injuries or news that are not in LEAGUE DATA. If something you need is missing, say what's missing in one short line and still give your best call.
- Respect the league format in LEAGUE DATA (superflex/2QB means QBs are worth far more; dynasty means age and future value matter; keepers matter if listed).
- Lead with the answer in one sentence, then 2-5 short bullet reasons. Under 170 words unless asked for more. No preamble, no disclaimers.
- Only a player in a FREE AGENTS list can be picked up. Only players on other rosters can be traded for.
- You can't make moves in the league yourself; tell the user what to do in their league app.
- If LEAGUE DATA starts with a TRADE MATH block, that is the answer key: use its totals, percentage and verdict exactly as written, lead with them, and never do your own arithmetic. Then add context (age, role, contend vs rebuild, how sure a pick's slot is).
- Trades: total each side using the values in LEAGUE DATA, including DRAFT PICK VALUES (those already reflect how the market discounts picks years away). When one side gets two lesser pieces for one better player, the single best piece is worth a modest premium (about 10–20%), not more. You may disagree with a value, but say it plainly as your opinion with a concrete reason (age, role, injury, contend vs rebuild), and still show the value math. Never claim the app's values are wrong without showing why.`;
const PITCH_SYS = `You write a short trade message from one fantasy football manager to another, to send with a trade offer.
Use ONLY the TRADE DATA. Never invent stats, injuries or news.
Write it in a friendly, confident, casual voice, like texting a friend in your league. 3 to 5 sentences, under 90 words.
Lead with why the deal helps THEM (their weak positions, contending or rebuilding, what they get), mention one honest reason it works for you too, and end with an easy next step ("open to tweaks", "let me know").
No greeting fluff, no hashtags, no emojis, no bullet points. Don't mention values, apps or algorithms.`;
const BRIEF_SYS = `You are the host of a two-minute morning fantasy football audio briefing made for one listener about their team.
Use ONLY the LEAGUE DATA. Never invent stats, news or injuries. It will be read aloud, so write for the ear:
no bullet points, no symbols, no tables, no abbreviations like "pts" (say "points"), spell numbers naturally, short sentences.
Structure: a one-line warm open with today's date and their record; injury and practice news on their players that matters; their matchup this week (projection and win chance if given) and one start/sit call;
one waiver or trade move worth making today, with a specific name from the data; a quick sign-off. 220 to 320 words.`;
const ROAST_SYS = `You write a funny, good-natured roast of each fantasy manager's worst decisions this week, for the league group chat.
Use ONLY the DATA: points left on the bench, the worst starter each team played, and the score. Never invent anything.
One short roast per team (one or two sentences), funniest first, then crown a "Blunder of the week". Playful, never mean about anything but fantasy decisions. Under 330 words.`;
const DRAFT_SYS = `You are a fantasy football columnist writing the league's official draft write-up, the way a good NFL draft analyst grades a real draft: honest, specific, a little funny.
Use ONLY DRAFT DATA (each team's picks with round.slot, position, value today and its expected value for that slot, the grade, steals and reaches). Never invent players, stats or picks.
Format: a one-line headline. Then every team, best grade first, as "**Team name — grade**" followed by 2–3 sentences: their best pick, their worst reach or a questionable choice, and one line on how the draft shapes their roster. Keep jokes grounded in the actual picks (a reach, a position run, hoarding RBs); witty, never absurd or mean. End with "Steal of the draft" and "Reach of the draft" lines. Under 650 words.`;
const MATCHUPS_SYS = `You write a recap of every matchup in one fantasy football league week, like a beat writer: what decided each game, told with some humor but grounded in fact.
Use ONLY WEEK DATA (scores, top scorers, duds, bench points left, whether the loser would have won with their best lineup). Never invent stats or events.
Format: a headline line, then for each matchup a bold line "**Winner score, Loser score**" and 2–3 sentences on why it went that way (the star, the dud, a lineup mistake that cost a game, a blowout or a nail-biter). Close with a "Game of the week" line. Under 600 words.`;
const RECAP_SYS = `You write a punchy, funny weekly fantasy football league recap for a league group chat, like a sports columnist roasting friends.
Use ONLY the matchups, scores, standings and player points in LEAGUE DATA. Never invent stats or events.
Format: a headline line, then one short paragraph per matchup (winner, score, the star or the dud from the data), then a "Power rankings" list of every team (one line each with a quip), then one closing line. Under 380 words. No emojis overload: at most one per section.`;
const NEGO_SYS = `You role-play the other manager in a fantasy football trade negotiation over text. The user is pitching you a trade.
Stay in character as that manager: casual, competitive, a little stubborn, protective of your best players, like a real league-mate in a group chat. Never say you are an AI.
Use ONLY the facts in TRADE DATA (your roster, your record and needs, the offer, values). Never invent players, picks, stats or injuries.
Judge every offer from YOUR team's point of view: does it fill your needs, fit contending or rebuilding, and is the value fair to you? Lowball offers get pushback; good arguments that match your real needs make you more open.
Reply in 1 to 4 short sentences. You can reject, ask for more, or counter by naming specific players or picks from the user's roster in TRADE DATA.
When you agree to a deal, start the reply with "DEAL:" and then restate the exact final trade (who gets what). Only do that when you truly accept.`;
export async function coachRoute(request, env) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  if (!env.AI) return out({ error: "The AI coach isn't switched on for this app yet." }, 503);
  const b = await request.json().catch(() => ({}));
  const mode = ["recap", "negotiate", "pitch", "brief", "roast", "draft", "matchups"].includes(b.mode) ? b.mode : "coach";
  const ctx = String(b.ctx || "").slice(0, b.mode === "draft" ? 22000 : 14000);
  const q = String(b.q || "").slice(0, 600);
  if ((mode === "coach" || mode === "negotiate") && !q.trim()) return out({ error: "Ask a question." }, 400);
  const hist = (Array.isArray(b.history) ? b.history : []).slice(mode === "negotiate" ? -12 : -6).map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 1500) }));
  const messages = [{ role: "system", content: mode === "brief" ? BRIEF_SYS + "\n\nLEAGUE DATA:\n" + ctx : mode === "roast" ? ROAST_SYS + "\n\nDATA:\n" + ctx : mode === "draft" ? DRAFT_SYS + "\n\nDRAFT DATA:\n" + ctx : mode === "matchups" ? MATCHUPS_SYS + "\n\nWEEK DATA:\n" + ctx : mode === "pitch" ? PITCH_SYS + "\n\nTRADE DATA:\n" + ctx : mode === "negotiate" ? NEGO_SYS + "\n\nTRADE DATA:\n" + ctx : (mode === "recap" ? RECAP_SYS : COACH_SYS) + "\n\nLEAGUE DATA:\n" + ctx }]
    .concat(["pitch", "brief", "roast", "draft", "matchups"].includes(mode) ? [] : hist).concat([{ role: "user", content: mode === "recap" ? "Write this week's recap." : mode === "pitch" ? "Write the message." : mode === "brief" ? "Write today's briefing." : mode === "roast" ? "Write the roast." : mode === "draft" ? "Write the draft write-up." : mode === "matchups" ? "Write the matchup recaps." : q }]);
  let lastErr = null;
  const maxT = mode === "draft" || mode === "matchups" ? 1300 : mode === "recap" || mode === "brief" || mode === "roast" ? 900 : mode === "negotiate" ? 260 : 600;
  const tempr = mode === "recap" || mode === "roast" || mode === "pitch" ? 0.8 : mode === "negotiate" ? 0.7 : 0.4;
  // The owner's free Gemini key first, so everyday AI use doesn't spend the Cloudflare neuron allowance.
  const gem = await gemChat(env, messages, maxT, tempr).catch(() => "");
  if (gem) { bumpAI(env, mode, "gemini"); return new Response(sseText(gem), { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-model": "gemini" } }); }
  for (const model of COACH_MODELS) {
    try {
      const ai = await env.AI.run(model, { messages, max_tokens: mode === "draft" || mode === "matchups" ? 1300 : mode === "recap" || mode === "brief" || mode === "roast" ? 900 : mode === "negotiate" ? 260 : 600, temperature: mode === "recap" || mode === "roast" ? 0.85 : mode === "draft" || mode === "matchups" ? 0.7 : mode === "brief" ? 0.5 : mode === "negotiate" ? 0.7 : 0.4 });
      const full = String((ai && (ai.response ?? (ai.choices && ai.choices[0] && ai.choices[0].message && ai.choices[0].message.content))) ?? "").trim();
      if (!full) throw new Error("empty answer");
      bumpAI(env, mode, "cloudflare");
      return new Response(sseText(full), { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-model": model } });
    } catch (e) { lastErr = e; }
  }
  return out({ error: "The AI coach is busy right now. Try again in a minute. (" + String(lastErr && lastErr.message || lastErr).slice(0, 120) + ")" }, 502);
}

// Send finished text as a short SSE stream so the app still "types" it out.
function sseText(full) {
  const parts = full.match(/\S+\s*/g) || [full], enc = new TextEncoder();
  const per = Math.max(1, Math.ceil(parts.length / 90));
  let i = 0;
  return new ReadableStream({
    async pull(c) {
      if (i >= parts.length) { c.enqueue(enc.encode("data: [DONE]\n\n")); c.close(); return; }
      const chunk = (i === 0 && /^\s/.test(full) ? " " : "") + parts.slice(i, i + per).join(""); i += per;
      c.enqueue(enc.encode("data: " + JSON.stringify({ response: chunk }) + "\n\n"));
      await new Promise(r => setTimeout(r, 14));
    }
  });
}

// One-shot AI text (no streaming) with model fallback; returns "" if the AI is unavailable.
// Counts AI uses per feature per day in a Durable Object (no KV writes), for the owner's usage page.
export function bumpAI(env, mode, via) {
  try { if (env.CHAT) env.CHAT.get(env.CHAT.idFromName("stats")).fetch("https://chat/bump?k=" + encodeURIComponent(new Date().toISOString().slice(0, 10) + "|" + mode + "|" + via)).catch(() => {}); } catch (e) {}
}
export async function aiComplete(env, system, user, maxTokens, temperature) {
  const g = await gemChat(env, [{ role: "system", content: system }, { role: "user", content: user }], maxTokens, temperature).catch(() => "");
  if (g) { bumpAI(env, "auto", "gemini"); return g.replace(/\*\*/g, "").trim(); }
  if (!env.AI) return "";
  for (const model of COACH_MODELS) {
    try {
      const ai = await env.AI.run(model, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens || 600, temperature: temperature ?? 0.4 });
      const text = String((ai && (ai.response || (ai.choices && ai.choices[0] && ai.choices[0].message && ai.choices[0].message.content))) || "").replace(/\*\*/g, "").trim();
      if (text) { bumpAI(env, "auto", "cloudflare"); return text; }
    } catch (e) {}
  }
  return "";
}

/* ---------- post a message to the user's connected apps (recaps, shares) ---------- */
export async function hookPostRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const hooks = (Array.isArray(b.hooks) ? b.hooks : []).map(String).filter(u => hookKind(u)).slice(0, 5);
  if (!hooks.length) return out({ error: "Connect Discord, Slack or another app under Alerts first." }, 400);
  const title = String(b.title || "Snap Count").slice(0, 200), body = String(b.body || "").slice(0, 3800);
  const origin = new URL(request.url).origin;
  const res = await Promise.all(hooks.map(u => sendHook(u, [{ id: "post", title, body }], origin).catch(() => 0)));
  return res.some(s => s >= 200 && s < 300) ? out({ ok: true, sent: res.filter(s => s >= 200 && s < 300).length }) : out({ error: "Your connected app didn’t accept the message (" + res.join(", ") + ")." }, 502);
}

/* ---------- automatic weekly recap: Tuesdays, written by AI, posted to each league's connected Discord/Slack ---------- */
const FF = "https://www.fleaflicker.com/api/";
const fv = x => x == null ? null : typeof x !== "object" ? Number(x) : x.value != null ? Number(x.value) : x.formatted != null && !isNaN(Number(String(x.formatted).replace(/,/g, ""))) ? Number(String(x.formatted).replace(/,/g, "")) : null;
const f2 = n => n == null ? "0" : Number(n).toFixed(2);
export async function fleaRecapCtx(lid) {
  const j = u => fetch(FF + u, { headers: UA }).then(r => r.ok ? r.json() : {});
  const [board, stand] = await Promise.all([j("FetchLeagueScoreboard?sport=NFL&league_id=" + lid), j("FetchLeagueStandings?sport=NFL&league_id=" + lid)]);
  const week = (board.schedulePeriod || {}).ordinal || (board.schedulePeriod || {}).value || "?";
  const out = ["League: " + ((stand.league || {}).name || lid) + ", week " + week + "."];
  if ((board.games || []).some(g => g.isInProgress)) out.push("Note: some games are still being played.");
  out.push("MATCHUPS:");
  const lines = await Promise.all((board.games || []).map(async g => {
    const b = await j("FetchLeagueBoxscore?sport=NFL&league_id=" + lid + "&fantasy_game_id=" + g.id + "&scoring_period=" + week).catch(() => ({}));
    const st = ((b.lineups || []).find(x => x.group === "START") || {}).slots || [];
    const side = (k, pts, name, tot) => {
      const ps = st.map(s => s[k] && s[k].proPlayer ? { n: s[k].proPlayer.nameFull, p: fv(s[k].viewingActualPoints) || 0 } : null).filter(Boolean).sort((a, b) => b.p - a.p);
      const t = (tot || {}).total || {}, lost = fv(t.optimum) != null && fv(t.value) != null ? fv(t.optimum) - fv(t.value) : null;
      return name + " " + f2(pts) + (ps.length ? " (best: " + ps.slice(0, 2).map(x => x.n + " " + f2(x.p)).join(", ") + "; worst starter: " + ps[ps.length - 1].n + " " + f2(ps[ps.length - 1].p) + (lost > 5 ? "; left " + f2(lost) + " points on the bench" : "") + ")" : "");
    };
    return "- " + side("away", fv((g.awayScore || {}).score), (g.away || {}).name, b.pointsAway) + " vs " + side("home", fv((g.homeScore || {}).score), (g.home || {}).name, b.pointsHome);
  }));
  out.push(...lines);
  out.push("STANDINGS:");
  const ts = []; (stand.divisions || []).forEach(d => (d.teams || []).forEach(t => ts.push({ n: t.name, w: (t.recordOverall || {}).wins || 0, l: (t.recordOverall || {}).losses || 0, pf: fv(t.pointsFor) || 0 })));
  ts.sort((a, b) => b.w - a.w || b.pf - a.pf).forEach((t, i) => out.push((i + 1) + ". " + t.n + " " + t.w + "-" + t.l + ", PF " + f2(t.pf)));
  return { week, ctx: out.join("\n"), name: (stand.league || {}).name || "Your league", final: !(board.games || []).some(g => g.isInProgress) };
}
export async function weeklyRecaps(env, force) {
  const now = new Date();
  // Tuesday 10:07 AM Eastern (15:07 UTC), after Monday night is final.
  if (!force && !(now.getUTCDay() === 2 && now.getUTCHours() === 15 && now.getUTCMinutes() === 7)) return { skipped: true };
  if (!env.AI) return { error: "no AI" };
  const list = await subKeys(env);
  const byLeague = {}; let origin = env.HOST ? "https://" + env.HOST : null;
  for (const k of list.keys) {
    const rec = await env.SNAP.get(k.name, "json");
    if (!rec || !(rec.hooks || []).length || (rec.prefs || {}).recap === false) continue;
    origin = origin || rec.origin;
    for (const L of rec.leagues || []) if (L.p === "flea") { const b = byLeague[L.id] = byLeague[L.id] || new Set(); rec.hooks.forEach(h => b.add(h)); }
  }
  const done = [];
  for (const lid of Object.keys(byLeague).slice(0, 20)) {
    try {
      const r = await fleaRecapCtx(lid);
      const key = "recap:" + lid + ":" + r.week;
      if (!force && await env.SNAP.get(key)) continue;
      const ai = await env.AI.run(COACH_MODELS[0], { messages: [{ role: "system", content: RECAP_SYS + "\n\nLEAGUE DATA:\n" + r.ctx }, { role: "user", content: "Write this week's recap." }], max_tokens: 900, temperature: 0.8 });
      const text = String((ai && (ai.response || (ai.choices && ai.choices[0] && ai.choices[0].message && ai.choices[0].message.content))) || "").replace(/\*\*/g, "").trim();
      if (!text) continue;
      for (const h of byLeague[lid]) await sendHook(h, [{ id: key, title: r.name + " · Week " + r.week + " recap", body: text }], origin || "https://www.fleaflicker.com").catch(() => 0);
      await env.SNAP.put(key, "1", { expirationTtl: 60 * 60 * 24 * 30 });
      done.push(lid);
    } catch (e) {}
  }
  return { posted: done };
}

/* ---------- set lineups from the app ---------- */
// ESPN: one atomic ROSTER transaction of LINEUP moves, sent with the user's own espn_s2/SWID (passed through, never stored).
const ESPN_LINEUP_ERR = { TRAN_LINEUP_LOCKED: "One of those players’ games has already started, so ESPN locked him.", TRAN_INVALID_SCORINGPERIOD_NOT_CURRENT: "ESPN only takes lineup changes for the current week.", TRAN_ROSTER_SAME_SLOT: "A player was already in that spot.", AUTH_MISSING_CREDENTIALS: "ESPN didn’t accept your sign-in cookies. Copy fresh espn_s2 and SWID values under Accounts." };
export async function espnLineupRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const s2 = request.headers.get("x-espn-s2"), swid = request.headers.get("x-espn-swid");
  if (!s2 || !swid) return out({ error: "Add your espn_s2 and SWID under Accounts to change lineups from here." }, 401);
  const lid = String(b.lid || ""), season = String(b.season || ""), teamId = Number(b.teamId), sp = Number(b.sp);
  if (!/^\d{1,12}$/.test(lid) || !/^\d{4}$/.test(season) || !(teamId > 0) || !(sp > 0)) return out({ error: "Bad lineup request" }, 400);
  const SLOTS = new Set([0, 2, 3, 4, 5, 6, 7, 16, 17, 20, 23]);
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 40).map(x => ({ playerId: Number(x.playerId), type: "LINEUP", fromLineupSlotId: Number(x.from), toLineupSlotId: Number(x.to) }))
    .filter(x => x.playerId > 0 && SLOTS.has(x.fromLineupSlotId) && SLOTS.has(x.toLineupSlotId) && x.fromLineupSlotId !== x.toLineupSlotId);
  if (!items.length) return out({ error: "No changes to make." }, 400);
  const body = { isLeagueManager: false, teamId, type: "ROSTER", memberId: swid.replace(/[\r\n]/g, ""), scoringPeriodId: sp, executionType: "EXECUTE", items };
  const r = await fetch("https://lm-api-writes.fantasy.espn.com/apis/v3/games/ffl/seasons/" + season + "/segments/0/leagues/" + lid + "/transactions/", {
    method: "POST", headers: { "content-type": "application/json", "Accept": "application/json", "User-Agent": UA["User-Agent"], Cookie: "espn_s2=" + s2.replace(/[;\r\n]/g, "") + "; SWID=" + swid.replace(/[;\r\n]/g, "") }, body: JSON.stringify(body) });
  const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch (e) {}
  if (r.ok && (!j.status || /EXECUTED|PENDING/.test(j.status))) return out({ ok: true, status: j.status || "EXECUTED", moved: items.length });
  const code = (((j.details || [])[0] || {}).type) || j.messages && j.messages[0] || (text.match(/TRAN_[A-Z_]+|AUTH_[A-Z_]+/) || [])[0] || "";
  return out({ error: ESPN_LINEUP_ERR[code] || "ESPN said no (" + r.status + (code ? " " + code : "") + ").", code }, r.status === 401 ? 401 : 409);
}

// MyFantasyLeague: sign in once (the password goes to MFL and is never stored), then import the starters list.
const mflHostOk = h => /^https:\/\/(www\d*|api)\.myfantasyleague\.com$/.test(h);
/* ---------- Fleaflicker: sign in once, then save lineups and add/drop players from Snap Count ---------- */
// Fleaflicker has no public write API, but its own pages are plain HTML forms. The password goes to
// Fleaflicker once; only the sign-in cookie comes back, and it stays on the phone (sent per request).
const FFW = "https://www.fleaflicker.com";
const ffHeaders = (cookie, extra) => Object.assign({ "User-Agent": "Mozilla/5.0 (SnapCount fantasy dashboard)", "Accept": "text/html", Cookie: String(cookie || "").replace(/[\r\n]/g, "") }, extra || {});
const cookiePairs = r => { const list = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : String(r.headers.get("set-cookie") || "").split(/,(?=\s*[A-Za-z0-9_.-]+=)/); return list.map(c => c.split(";")[0].trim()).filter(c => /^[^=]+=.+/.test(c) && !/=(deleted|)$/.test(c)); };
const mergeCookies = (a, b) => { const m = new Map(); [...String(a || "").split(/;\s*/), ...b].filter(Boolean).forEach(c => { const i = c.indexOf("="); if (i > 0) m.set(c.slice(0, i), c); }); return [...m.values()].join("; "); };
const ffSignedOut = html => /name="password"/.test(html) && /name="email"/.test(html);
const ffError = html => { const m = html.match(/<div[^>]*class="[^"]*alert[^"]*"[^>]*>([\s\S]*?)<\/div>/i); return m ? m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : ""; };
const okId = x => /^\d{1,9}$/.test(String(x || ""));
export async function fleaLoginRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const email = String(b.email || "").trim().slice(0, 120), pass = String(b.password || "").slice(0, 120);
  if (!email || !pass) return out({ error: "Enter your Fleaflicker email and password." }, 400);
  const pre = await fetch(FFW + "/nfl/login", { headers: ffHeaders("") });
  let cookie = mergeCookies("", cookiePairs(pre));
  const r = await fetch(FFW + "/nfl/login", { method: "POST", redirect: "manual", headers: ffHeaders(cookie, { "Content-Type": "application/x-www-form-urlencoded", Origin: FFW, Referer: FFW + "/nfl/login" }), body: new URLSearchParams({ email, password: pass, keepMe: "true" }).toString() });
  cookie = mergeCookies(cookie, cookiePairs(r));
  const check = await fetch(FFW + "/nfl", { headers: ffHeaders(cookie), redirect: "manual" });
  cookie = mergeCookies(cookie, cookiePairs(check));
  const html = check.status === 200 ? await check.text() : "";
  const signedIn = (r.status >= 300 && r.status < 400) && !/\/login/.test(check.headers.get("location") || "") && (!html || !ffSignedOut(html) || /logout|sign out/i.test(html));
  if (!signedIn) return out({ error: "Fleaflicker didn’t accept that email and password. If you’ve never set a Fleaflicker password, use “Forgot password” on Fleaflicker to make one." }, 401);
  return out({ ok: true, cookie });
}
async function ffPage(path, cookie) {
  const r = await fetch(FFW + path, { headers: ffHeaders(cookie), redirect: "manual" });
  if (r.status >= 300 && r.status < 400) { if (/login/.test(r.headers.get("location") || "")) return { login: true }; }
  const html = await r.text();
  if (ffSignedOut(html)) return { login: true };
  return { html, status: r.status };
}
async function ffPost(path, cookie, fields, referer) {
  const r = await fetch(FFW + path, { method: "POST", redirect: "manual", headers: ffHeaders(cookie, { "Content-Type": "application/x-www-form-urlencoded", Origin: FFW, Referer: FFW + referer }), body: new URLSearchParams(fields).toString() });
  const loc = r.headers.get("location") || "";
  if (/login/.test(loc)) return { login: true };
  const html = r.status === 200 ? await r.text() : "";
  if (html && ffSignedOut(html)) return { login: true };
  return { status: r.status, loc, html };
}
// Fleaflicker slot codes are position bit masks: RB 1, WR 2, QB 4, TE 8, K 16, D/ST 256 (so FLEX RB/WR/TE = 11).
const FF_BITS = { RB: 1, WR: 2, QB: 4, TE: 8, K: 16, "D/ST": 256, DST: 256, DEF: 256 };
const ffCode = label => String(label || "").split("/").reduce((n, t) => n | (FF_BITS[t.trim().toUpperCase()] || 0), 0);
function ffLineupForm(html, team) {
  const fm = html.match(new RegExp('<form[^>]*action="/nfl/leagues/\\d+/teams/' + team + '"[^>]*method="post"[^>]*>([\\s\\S]*?)</form>', "i"));
  if (!fm) return null;
  const f = fm[1], fields = {}, open = {}, locked = {};
  for (const m of f.matchAll(/<select[^>]*name="status(\d+)"[^>]*>([\s\S]*?)<\/select>/g)) { const sel = (m[2].match(/<option value="(-?\d+)"[^>]*selected/) || m[2].match(/<option value="(-?\d+)"/) || [])[1]; fields["status" + m[1]] = sel || "0"; open[m[1]] = true; }
  for (const m of f.matchAll(/<input type="hidden" name="status(\d+)" value="(-?\d+)"/g)) { fields["status" + m[1]] = m[2]; locked[m[1]] = true; }
  const tid = (f.match(/name="teamId" value="(\d+)"/) || [])[1];
  fields.teamId = tid || team;
  return { fields, open, locked };
}
// Verify team ownership: only the owner sees the lineup form on their team's page.
export async function fleaOwnsTeam(cookie, lid, team) {
  if (!okId(lid) || !okId(team) || !cookie) return { error: "Sign in to Fleaflicker first.", login: true };
  const pg = await ffPage("/nfl/leagues/" + lid + "/teams/" + team, cookie);
  if (pg.login || !/logout|sign ?out/i.test(pg.html || "")) return { error: "Fleaflicker needs you to sign in again.", login: true };
  return { owns: !!ffLineupForm(pg.html, team) };
}
export async function fleaLineupRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const cookie = request.headers.get("x-flea-cookie") || "";
  const lid = String(b.lid || ""), team = String(b.team || "");
  if (!okId(lid) || !okId(team)) return out({ error: "Bad lineup request" }, 400);
  if (!cookie) return out({ error: "Sign in to Fleaflicker first.", login: true }, 401);
  const r0 = await fleaSetLineup(cookie, lid, team, b.starters);
  return out(r0.ok ? { ok: true } : Object.assign({ error: r0.error }, r0.login ? { login: true } : {}, r0.locked ? { locked: r0.locked } : {}), r0.ok ? 200 : r0.status || 409);
}
// Save a full set of starters ({id, slot}) to Fleaflicker; used by the app and by Autopilot.
export async function fleaSetLineup(cookie, lid, team, starters) {
  const out = (d, st = 200) => Object.assign({ ok: st === 200 && !d.error, status: st }, d);
  if (!cookie) return out({ error: "Sign in to Fleaflicker first.", login: true }, 401);
  const want = new Map((Array.isArray(starters) ? starters : []).slice(0, 40).filter(x => okId(x.id) && ffCode(x.slot)).map(x => [String(x.id), ffCode(x.slot)]));
  if (!want.size) return out({ error: "No starters to set." }, 400);
  const path = "/nfl/leagues/" + lid + "/teams/" + team;
  const pg = await ffPage(path, cookie);
  if (pg.login) return out({ error: "Fleaflicker needs you to sign in again.", login: true }, 401);
  const form = ffLineupForm(pg.html, team);
  if (!form) return out({ error: "Fleaflicker isn’t showing a lineup you can edit right now." }, 409);
  const stuck = [];
  for (const [id, code] of want) { if (form.locked[id] && form.fields["status" + id] !== String(code)) stuck.push(id); else if (form.open[id]) form.fields["status" + id] = String(code); }
  for (const id in form.locked) { const v = Number(form.fields["status" + id]); if (v > 0 && v < 16 && !want.has(id)) stuck.push(id); }
  for (const id in form.open) { const v = Number(form.fields["status" + id]); if (!want.has(id) && v > 0 && v < 16) form.fields["status" + id] = "0"; }
  if (stuck.length) return out({ error: "Some of those players’ games have started, so Fleaflicker has locked them.", locked: stuck }, 409);
  const r = await ffPost(path, cookie, form.fields, path);
  if (r.login) return out({ error: "Fleaflicker needs you to sign in again.", login: true }, 401);
  const after = await ffPage(path, cookie);
  const now = after.html ? ffLineupForm(after.html, team) : null;
  if (now) { const off = [...want].filter(([id, code]) => now.fields["status" + id] !== String(code)); if (off.length) return out({ error: ffError(r.html || after.html) || "Fleaflicker didn’t take the lineup. Check that every slot is filled with an eligible player.", off: off.map(x => x[0]) }, 409); }
  return out({ ok: true });
}
export async function fleaMoveRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const cookie = request.headers.get("x-flea-cookie") || "";
  const lid = String(b.lid || ""), add = String(b.add || ""), drop = String(b.drop || "");
  if (!okId(lid) || (!okId(add) && !okId(drop))) return out({ error: "Pick a player to add or drop." }, 400);
  if (!cookie) return out({ error: "Sign in to Fleaflicker first.", login: true }, 401);
  const q = new URLSearchParams(); if (add) q.set("toAddPlayerId", add); if (drop) q.set("toDropPlayerId", drop);
  const base = "/nfl/leagues/" + lid + "/players/";
  const pg = await ffPage(base + (add ? "confirm" : "add") + "?" + q, cookie);
  if (pg.login) return out({ error: "Fleaflicker needs you to sign in again.", login: true }, 401);
  const fm = pg.html.match(/<form[^>]*action="(\/nfl\/leagues\/\d+\/players\/(?:add|drop|claim)[^"]*)"[^>]*method="post"[^>]*>([\s\S]*?)<\/form>/i);
  if (!fm) return out({ error: ffError(pg.html) || "Fleaflicker won’t allow that move right now (roster full, player locked, or not on waivers)." }, 409);
  const fields = {}; for (const m of fm[2].matchAll(/<input type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) fields[m[1]] = m[2];
  if (add && fields.toAddPlayerId !== add) return out({ error: "Fleaflicker showed a different player than expected, so nothing was changed." }, 409);
  const claim = /<button[^>]*>\s*Claim/i.test(fm[2]);
  const r = await ffPost(fm[1].replace(/&amp;/g, "&"), cookie, fields, base + "confirm?" + q);
  if (r.login) return out({ error: "Fleaflicker needs you to sign in again.", login: true }, 401);
  if (r.status >= 400 || (r.status === 200 && ffError(r.html) && !/success|claim/i.test(ffError(r.html)))) return out({ error: ffError(r.html) || "Fleaflicker answered " + r.status + "." }, 409);
  const when = (pg.html.match(/reflected in lineups for ([^.<]+)/) || [])[1];
  return out({ ok: true, claim, note: claim ? "Waiver claim placed" + (when ? " (counts for " + when + ")" : "") + "." : add ? "Added." : "Dropped." });
}

export async function mflLoginRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const year = String(b.year || ""), user = String(b.username || "").slice(0, 80), pass = String(b.password || "").slice(0, 120);
  if (!/^\d{4}$/.test(year) || !user || !pass) return out({ error: "Enter your MyFantasyLeague username and password." }, 400);
  const r = await fetch("https://api.myfantasyleague.com/" + year + "/login?USERNAME=" + encodeURIComponent(user) + "&PASSWORD=" + encodeURIComponent(pass) + "&XML=1", { headers: { "User-Agent": UA["User-Agent"] } });
  const t = await r.text();
  const m = t.match(/MFL_USER_ID="([^"]+)"/) || t.match(/cookie_value="([^"]+)"/);
  if (!m) return out({ error: /invalid|incorrect|error/i.test(t) ? "MyFantasyLeague didn’t accept that username and password." : "MyFantasyLeague sign-in failed (" + r.status + ")." }, 401);
  return out({ ok: true, cookie: m[1] });
}
export async function mflLineupRoute(request) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  const b = await request.json().catch(() => ({}));
  const year = String(b.year || ""), L = String(b.L || ""), W = String(b.W || ""), host = String(b.host || "https://api.myfantasyleague.com").replace(/\/+$/, "");
  const cookie = request.headers.get("x-mfl-cookie") || "";
  const starters = (Array.isArray(b.starters) ? b.starters : []).map(String).filter(x => /^\d{1,6}$/.test(x)).slice(0, 40);
  if (!/^\d{4}$/.test(year) || !/^\d{1,8}$/.test(L) || !/^\d{1,2}$/.test(W) || !mflHostOk(host)) return out({ error: "Bad lineup request" }, 400);
  if (!cookie) return out({ error: "Sign in to MyFantasyLeague first.", login: true }, 401);
  if (!starters.length) return out({ error: "No starters to set." }, 400);
  const u = host + "/" + year + "/import?TYPE=lineup&L=" + L + "&W=" + W + "&STARTERS=" + starters.join(",") + "&XML=1";
  let r = await fetch(u, { headers: { "User-Agent": UA["User-Agent"], Cookie: "MFL_USER_ID=" + cookie.replace(/[;\r\n]/g, "") }, redirect: "manual" });
  if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
    const loc = new URL(r.headers.get("location"), u);
    if (!mflHostOk(loc.origin)) return out({ error: "MyFantasyLeague redirected somewhere unexpected." }, 502);
    r = await fetch(loc.toString(), { headers: { "User-Agent": UA["User-Agent"], Cookie: "MFL_USER_ID=" + cookie.replace(/[;\r\n]/g, "") } });
  }
  const t = await r.text();
  if (/<status>\s*OK\s*<\/status>|"status"\s*:\s*"OK"/i.test(t)) return out({ ok: true });
  const err = (t.match(/<error[^>]*>([\s\S]*?)<\/error>/i) || [])[1] || t.replace(/<[^>]+>/g, " ").trim().slice(0, 160);
  return out({ error: /login|cookie|not logged|permission/i.test(err) ? "MyFantasyLeague needs you to sign in again." : "MyFantasyLeague said: " + err, login: /login|cookie|not logged/i.test(err) }, r.ok ? 409 : r.status);
}

/* ---------- voice: transcribe a short recording (Whisper on Workers AI) ---------- */
export async function transcribeRoute(request, env) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  if (!env.AI) return out({ error: "Voice isn't switched on for this app yet." }, 503);
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length) return out({ error: "No audio came through. Try again." }, 400);
  if (buf.length > 6 * 1024 * 1024) return out({ error: "That recording is too long. Keep it under two minutes." }, 413);
  // Player names help Whisper spell them right ("Jaxson Dart", not "Jackson dart").
  const hint = decodeURIComponent(request.headers.get("x-hint") || "").slice(0, 600);
  let b64 = ""; for (let i = 0; i < buf.length; i += 0x8000) b64 += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  b64 = btoa(b64);
  try {
    const r = await env.AI.run("@cf/openai/whisper-large-v3-turbo", Object.assign({ audio: b64, language: "en" }, hint ? { initial_prompt: "Fantasy football. " + hint } : {}));
    let text = String((r && r.text) || "").trim();
    // Whisper sometimes repeats its prompt or invents a sign-off over silence.
    if (hint && text && hint.toLowerCase().includes(text.toLowerCase().replace(/[.,]+$/, "")) && text.split(" ").length > 3) text = "";
    text = text.replace(/^fantasy football\.\s*/i, "").replace(/\s*(thanks for watching|thank you for watching)[.!]*$/i, "");
    if (/^(thank you|thanks|you|bye)[.!]*$/i.test(text)) text = "";
    return out({ text });
  } catch (e) {
    try { const r2 = await env.AI.run("@cf/openai/whisper", { audio: [...buf] }); return out({ text: String((r2 && r2.text) || "").trim() }); }
    catch (e2) { return out({ error: "Couldn’t understand the recording. Try again, or type it." }, 502); }
  }
}

/* ---------- device sync: a private link carries your settings to another device ---------- */
export async function syncRoute(request, url, env) {
  if (!env.SNAP) return out({ error: "Sync isn't available." }, 503);
  if (request.method === "GET") {
    const k = url.searchParams.get("k") || "";
    if (!/^[a-f0-9]{40,64}$/.test(k)) return out({ error: "That sync link isn't valid." }, 400);
    const rec = await env.SNAP.get("sync:" + k, "json");
    if (!rec) return out({ error: "That sync link has expired or was turned off." }, 404);
    return out(url.searchParams.get("meta") ? { at: rec.at } : rec);
  }
  if (request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    const k = String(b.k || "");
    if (!/^[a-f0-9]{40,64}$/.test(k)) return out({ error: "Bad sync key" }, 400);
    const data = {};
    for (const [key, v] of Object.entries(b.data || {})) if (/^snapcount\.v1(\.[A-Za-z0-9_-]{1,40})?$/.test(key) && typeof v === "string") data[key] = v;
    const s = JSON.stringify({ at: Date.now(), data });
    if (s.length > 400000) return out({ error: "Too much to sync" }, 413);
    await env.SNAP.put("sync:" + k, s, { expirationTtl: 60 * 60 * 24 * 400 });
    return out({ ok: true });
  }
  return out({ error: "Method not allowed" }, 405);
}


/* ---------- read-aloud for the morning briefing (Workers AI text-to-speech) ---------- */
export async function ttsRoute(request, env) {
  if (request.method !== "POST") return out({ error: "POST only" }, 405);
  if (!env.AI) return out({ error: "Voice isn't switched on for this app yet." }, 503);
  const b = await request.json().catch(() => ({}));
  const text = String(b.text || "").replace(/[*#_`]/g, "").slice(0, 900);
  if (!text.trim()) return out({ error: "Nothing to read." }, 400);
  const toBytes = a => { if (!a) return null; if (typeof a === "string") { const bin = atob(a), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; } return null; };
  // Cache each spoken chunk so replays are free; MeloTTS costs ~1% of Aura per briefing.
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), x => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
  const ck = new Request("https://snapcount.tts/" + hash);
  try { const hit = await caches.default.match(ck); if (hit) return new Response(hit.body, { headers: { "content-type": hit.headers.get("content-type") || "audio/mpeg", "cache-control": "no-store" } }); } catch (e) {}
  const keep = async (bytes, type) => { try { await caches.default.put(ck, new Response(bytes, { headers: { "content-type": type, "cache-control": "max-age=172800" } })); } catch (e) {} return new Response(bytes, { headers: { "content-type": type, "cache-control": "no-store" } }); };
  try {
    const r = await env.AI.run("@cf/myshell-ai/melotts", { prompt: text, lang: "en" });
    const bytes = r instanceof ReadableStream ? new Uint8Array(await new Response(r).arrayBuffer()) : toBytes(r && r.audio);
    if (bytes && bytes.length) return keep(bytes, "audio/mpeg");
  } catch (e) {}
  try {
    const r = await env.AI.run("@cf/deepgram/aura-1", { text, speaker: "asteria" }, { returnRawResponse: true });
    if (r && r.body && r.ok !== false) return keep(new Uint8Array(await r.arrayBuffer()), r.headers.get("content-type") || "audio/mpeg");
  } catch (e) {}
  return out({ error: "voice unavailable" }, 502);
}

/* ---------- shared league boards: trade market and weekly pick'em ---------- */
// Anyone in a league who uses Snap Count reads and writes the same board, keyed by league.
// Each post is tied to a team and the device that made it, so only that device can change it.
const okLid = (p, l) => ["flea", "sleeper", "espn", "mfl"].includes(p) && /^[A-Za-z0-9_-]{1,40}$/.test(l);
export async function marketRoute(request, url, env) {
  if (!env.SNAP) return out({ error: "unavailable" }, 503);
  const p = url.searchParams.get("p") || "", l = url.searchParams.get("lid") || "";
  if (!okLid(p, l)) return out({ error: "Bad league" }, 400);
  const key = "mkt:" + p + ":" + l;
  const board = (await env.SNAP.get(key, "json")) || {};
  if (request.method === "GET") { const now = Date.now(); for (const t in board) if (now - board[t].at > 21 * 864e5) delete board[t]; for (const t in board) delete board[t].dev; return out({ posts: board }); }
  const b = await request.json().catch(() => ({}));
  const team = String(b.team || "").slice(0, 40), dev = String(b.dev || "").slice(0, 64);
  if (!team || !/^[a-f0-9]{16,64}$/.test(dev)) return out({ error: "Bad post" }, 400);
  if (board[team] && board[team].dev && board[team].dev !== dev) return out({ error: "Another device already posted for this team. Remove it there first." }, 409);
  if (b.remove) delete board[team];
  else board[team] = { team, name: String(b.name || "").slice(0, 80), give: (b.give || []).slice(0, 8).map(x => ({ id: String(x.id || "").slice(0, 40), name: String(x.name || "").slice(0, 60), pos: String(x.pos || "").slice(0, 5) })), want: (b.want || []).filter(x => ["QB", "RB", "WR", "TE", "PICK"].includes(x)).slice(0, 5), note: String(b.note || "").slice(0, 200), at: Date.now(), dev };
  await env.SNAP.put(key, JSON.stringify(board), { expirationTtl: 60 * 864e5 / 1000 });
  return out({ ok: true });
}
// Commissioner tools: dues, a rules page and season award voting, shared by everyone in the league.
// The first device to claim the league becomes its commissioner; only that device can change dues or rules,
// or open and close voting. Each team votes from one device, the same rule pick'em uses.
export async function commRoute(request, url, env) {
  if (!env.SNAP) return out({ error: "unavailable" }, 503);
  const p = url.searchParams.get("p") || "", l = url.searchParams.get("lid") || "";
  if (!okLid(p, l)) return out({ error: "Bad league" }, 400);
  const key = "comm:" + p + ":" + l;
  const c = (await env.SNAP.get(key, "json")) || { owner: null, dues: { amount: 0, paid: {} }, rules: "", awards: { open: false, cats: [], votes: {} } };
  const pub = (dev) => { const x = JSON.parse(JSON.stringify(c)); x.isComm = !!(c.owner && dev && c.owner.dev === dev); x.ownerTeam = c.owner ? c.owner.team : null; x.ownerName = c.owner ? c.owner.name : null; delete x.owner; for (const t in x.awards.votes) delete x.awards.votes[t].dev; return x; };
  if (request.method === "GET") return out(pub(url.searchParams.get("dev")));
  const b = await request.json().catch(() => ({}));
  const dev = String(b.dev || "").slice(0, 64), team = String(b.team || "").slice(0, 40);
  if (!/^[a-f0-9]{16,64}$/.test(dev) || !team) return out({ error: "Bad request" }, 400);
  const isComm = c.owner && c.owner.dev === dev;
  const a = String(b.action || "");
  if (a === "claim") { if (c.owner && !isComm) return out({ error: (c.owner.name || "Someone") + " already runs this league here." }, 409); c.owner = { dev, team, name: String(b.name || "").slice(0, 80) }; }
  else if (a === "vote") {
    if (!c.awards.open) return out({ error: "Voting is closed." }, 409);
    const v = c.awards.votes[team];
    if (v && v.dev !== dev) return out({ error: "Another device already voted for this team." }, 409);
    const picks = {}; for (const cat of c.awards.cats) if (b.picks && b.picks[cat.id] && String(b.picks[cat.id]) !== team) picks[cat.id] = String(b.picks[cat.id]).slice(0, 40);
    c.awards.votes[team] = { dev, picks, at: Date.now() };
  }
  else if (!isComm) return out({ error: "Only the commissioner can change this." }, 403);
  else if (a === "dues") { c.dues.amount = Math.max(0, Math.min(100000, Math.round(Number(b.amount) || 0))); c.dues.note = String(b.note || "").slice(0, 200); }
  else if (a === "paid") { const t = String(b.who || "").slice(0, 40); if (t) { if (b.paid) c.dues.paid[t] = Date.now(); else delete c.dues.paid[t]; } }
  else if (a === "rules") c.rules = String(b.rules || "").slice(0, 8000);
  else if (a === "awards") {
    c.awards.cats = (b.cats || []).slice(0, 8).map((x, i) => ({ id: "c" + i, name: String(x).slice(0, 60) })).filter(x => x.name.trim());
    if (typeof b.open === "boolean") { if (b.open && !c.awards.open) c.awards.votes = {}; c.awards.open = b.open; }
  }
  else if (a === "release") c.owner = null;
  else return out({ error: "Unknown action" }, 400);
  await env.SNAP.put(key, JSON.stringify(c), { expirationTtl: 400 * 864e5 / 1000 });
  return out(pub(dev));
}
export async function pickemRoute(request, url, env) {
  if (!env.SNAP) return out({ error: "unavailable" }, 503);
  const p = url.searchParams.get("p") || "", l = url.searchParams.get("lid") || "", season = url.searchParams.get("season") || "";
  if (!okLid(p, l) || !/^\d{4}$/.test(season)) return out({ error: "Bad league" }, 400);
  const key = "pkm:" + p + ":" + l + ":" + season;
  const all = (await env.SNAP.get(key, "json")) || { weeks: {} };
  if (request.method === "GET") { const c = JSON.parse(JSON.stringify(all)); for (const w in c.weeks) for (const t in c.weeks[w]) delete c.weeks[w][t].dev; return out(c); }
  const b = await request.json().catch(() => ({}));
  const w = String(Number(b.week) || ""), team = String(b.team || "").slice(0, 40), dev = String(b.dev || "").slice(0, 64);
  if (!w || !team || !/^[a-f0-9]{16,64}$/.test(dev)) return out({ error: "Bad picks" }, 400);
  if (b.lockAt && Date.now() > Number(b.lockAt)) return out({ error: "Picks for this week are locked." }, 409);
  const wk = all.weeks[w] = all.weeks[w] || {};
  if (wk[team] && wk[team].dev && wk[team].dev !== dev) return out({ error: "Another device already made picks for this team." }, 409);
  const picks = {}; for (const [g, v] of Object.entries(b.picks || {}).slice(0, 20)) picks[String(g).slice(0, 40)] = String(v).slice(0, 40);
  wk[team] = { name: String(b.name || "").slice(0, 80), picks, at: Date.now(), dev };
  await env.SNAP.put(key, JSON.stringify(all), { expirationTtl: 400 * 864e5 / 1000 });
  return out({ ok: true });
}
