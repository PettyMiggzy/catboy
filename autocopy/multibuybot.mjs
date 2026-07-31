// ────────────────────────────────────────────────────────────────────────────
// Multi-chain Buy Bot — standalone (Robinhood Chain mainnet + Solana)
//
// A clean, self-contained buy-alert bot, separate from the HoodXChange bot so
// the two can't interfere. Watches a configured list of tokens on Robinhood
// Chain (EVM, chainId 4663) AND Solana, and posts a buy alert to one Telegram
// chat/channel.
//
// Anti-miss design baked in from the start (the things that made other bots
// drop buys):
//   • EVM: confirmation lag + re-scan overlap + on-disk cursor, so it never
//     advances past a block whose logs the RPC hasn't indexed, and it backfills
//     across restarts instead of skipping. A persisted seen-set prevents any
//     double-posting.
//   • SOL: persisted seen-signature set → catches buys that happened during
//     downtime on the next poll, without replaying old ones.
//
// Config is 100% env (nothing secret in code). See multibuybot.env.example.
//   Required:  TG_BOT_TOKEN, TG_CHAT_ID
//   Watch:     WATCH_RHC="0xtoken1,0xtoken2"   WATCH_SOL="mint1,mint2"
//   Optional:  RHC_RPC, SOL_RPC (comma-separated failover), MIN_USD, ETHUSD,
//              EVM_POLL_MS, SOL_POLL_MS, EVM_CONF, EVM_OVERLAP, EXPLORER_TX
// Run:  pm2 start autocopy/multibuybot.mjs --name mc-buybot
// ────────────────────────────────────────────────────────────────────────────
import { createPublicClient, http, fallback, keccak256, toHex } from "viem";
import fs from "fs";

// never let a stray async error kill the bot
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e?.stack || e?.message || e));
process.on("uncaughtException",  (e) => console.error("[uncaughtException]",  e?.stack || e?.message || e));

// ---- env loader (local .env next to this file, then process.env) ----
function loadEnvFile(url) {
  try {
    if (!fs.existsSync(url)) return {};
    return Object.fromEntries(
      fs.readFileSync(url, "utf8").trim().split("\n")
        .filter(l => l.includes("=") && !l.trim().startsWith("#"))
        .map(l => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")]; })
    );
  } catch { return {}; }
}
const env = {
  ...loadEnvFile(new URL("./multibuybot.env", import.meta.url)),
  ...loadEnvFile(new URL("./deploy/.env", import.meta.url)),
  ...process.env,
};
const req = (k) => { if (!env[k]) { console.error(`FATAL: missing ${k} in multibuybot.env / process.env`); process.exit(1); } return env[k]; };
const BOT     = req("TG_BOT_TOKEN");
const TG_CHAT = req("TG_CHAT_ID");
const MIN_USD = Number(env.MIN_USD || 0);
const EVM_POLL_MS = Number(env.EVM_POLL_MS || 4000);
const SOL_POLL_MS = Number(env.SOL_POLL_MS || 6000);
const EVM_CONF    = Number(env.EVM_CONF || 2);      // blocks to lag behind the tip (RPC log-index safety)
const EVM_OVERLAP = Number(env.EVM_OVERLAP || 5);   // blocks to re-scan each tick (deduped)
const EXPLORER_TX = (env.EXPLORER_TX || "https://robinhoodchain.blockscout.com/tx/").replace(/\/?$/, "/");

// ---- Robinhood Chain (EVM) constants ----
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73".toLowerCase();
const V3FACTORY = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";
const ZERO = "0x0000000000000000000000000000000000000000";
const FREE_RHC_RPCS = [
  "https://rpc.mainnet.chain.robinhood.com",
  "https://rpc.arrowrpc.com",
];
const RHC_RPCS = [...new Set([
  ...String(env.RHC_RPC || "").split(",").map(s => s.trim()),
  ...FREE_RHC_RPCS,
].filter(u => /^https?:\/\//i.test(u)))];
const chain = { id: 4663, name: "rh", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RHC_RPCS } } };
const rpcTransport = (o) => fallback(RHC_RPCS.map(u => http(u, o)), { rank: false, retryCount: 0 });
const pub  = createPublicClient({ chain, transport: rpcTransport({ timeout: 15000, retryCount: 2 }) });
const scan = createPublicClient({ chain, transport: rpcTransport({ timeout: 20000, retryCount: 1 }) });

const FAC     = [{ name: "getPool", type: "function", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }, { type: "uint24" }], outputs: [{ type: "address" }] }];
const POOLABI = [{ name: "token0", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }];
const ERC20   = [
  { name: "symbol",      type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { name: "decimals",    type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { name: "totalSupply", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
];
const swapTopic = keccak256(toHex("Swap(address,address,int256,int256,uint160,uint128,int24)"));
const s256 = h => { let n = BigInt("0x" + h); if (n >= 2n ** 255n) n -= 2n ** 256n; return n; };
const abs  = n => n < 0n ? -n : n;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ticker = s => "$" + String(s).replace(/^\$+/, "").trim();
const short = a => a ? a.slice(0, 6) + "…" + a.slice(-4) : "?";
const fmt = n => n >= 1e6 ? (n/1e6).toFixed(2)+"M" : n >= 1e3 ? (n/1e3).toFixed(1)+"K" : n.toLocaleString(undefined,{maximumFractionDigits:2});

// ---- persistent state (cursor + seen-sets), atomic writes ----
const STATE = new URL("./.mbstate.json", import.meta.url);
let state = (() => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } })();
state.evmSeen = state.evmSeen || [];     // "txhash:logIndex"
state.solSeen = state.solSeen || [];     // "sig"
state.evmCursor = state.evmCursor || 0;  // last EVM block fully scanned
let _saveT = 0;
function saveState() {                    // debounced atomic write
  const now = Date.now();
  if (now - _saveT < 1500) return; _saveT = now;
  try { const tmp = new URL(STATE.href + ".tmp"); fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, STATE); }
  catch (e) { console.error("state save failed:", e.message); }
}
const evmSeen = new Set(state.evmSeen);
const solSeen = new Set(state.solSeen);
const remember = (set, arrKey, key, cap) => { set.add(key); state[arrKey] = [...set].slice(-cap); saveState(); };

// ---- ETH price: fixed via env, else live (Coingecko) with fallback ----
let _eth = { v: Number(env.ETHUSD || 0), at: 0 };
async function ethUsd() {
  if (env.ETHUSD) return Number(env.ETHUSD);                 // pinned
  if (_eth.v && Date.now() - _eth.at < 5 * 60e3) return _eth.v;
  try {
    const j = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd").then(r => r.json());
    const p = Number(j?.ethereum?.usd || 0); if (p > 0) _eth = { v: p, at: Date.now() };
  } catch {}
  return _eth.v || 1872;
}

// ---- Telegram ----
const api  = (m, p) => fetch(`https://api.telegram.org/bot${BOT}/${m}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p) }).then(r => r.json()).catch(e => ({ ok: false, e: e.message }));
const send = (text, extra = {}) => api("sendMessage", { chat_id: TG_CHAT, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });

function buyBar(usd) { const n = Math.max(1, Math.min(20, Math.floor(usd / 10))); return "🟢".repeat(n); }
async function postAlert(c, { spent, usd, tokens, mc, buyer, txUrl, symbolCur }) {
  const lines = [
    `${ticker(c.sym)} <b>Buy!</b> 🟢`,
    ``,
    `${buyBar(usd)}`,
    `💵 <b>${spent.toFixed(4)} ${symbolCur}</b>  ($${fmt(usd)})`,
    `📥 ${fmt(tokens)} ${ticker(c.sym)}`,
    mc > 0 ? `📊 MC: $${fmt(mc)}` : ``,
    `👤 <a href="${txUrl}">${short(buyer)}</a> · <a href="${txUrl}">Tx</a>`,
    c.chart ? `📈 <a href="${c.chart}">Chart</a>` : ``,
  ].filter(Boolean);
  await send(lines.join("\n"), c.buy ? { reply_markup: { inline_keyboard: [[{ text: "⚡ Buy", url: c.buy }]] } } : {});
}

// ════════════════════════ EVM (Robinhood Chain) ════════════════════════
const evmReg = {}; // pool(lowercase) -> config
async function resolveEvmPool(ca) {
  for (const f of [10000, 3000, 500, 100]) {
    try { const p = await pub.readContract({ address: V3FACTORY, abi: FAC, functionName: "getPool", args: [ca, WETH, f] }); if (p && p.toLowerCase() !== ZERO) return { pool: p, fee: f }; } catch {}
  }
  return null;
}
async function registerEvm(ca) {
  ca = ca.trim(); if (!/^0x[0-9a-fA-F]{40}$/.test(ca)) { console.error("skip bad EVM token:", ca); return; }
  const rp = await resolveEvmPool(ca);
  if (!rp) { console.error("no RHC pool found for", ca, "(will retry on next boot)"); return; }
  let sym = "$TOKEN", dec = 18, ts = 0n, wethIsT0 = false;
  try { sym = ticker(await pub.readContract({ address: ca, abi: ERC20, functionName: "symbol" })); } catch {}
  try { dec = Number(await pub.readContract({ address: ca, abi: ERC20, functionName: "decimals" })); } catch {}
  try { ts  = await pub.readContract({ address: ca, abi: ERC20, functionName: "totalSupply" }); } catch {}
  try { wethIsT0 = (await pub.readContract({ address: rp.pool, abi: POOLABI, functionName: "token0" })).toLowerCase() === WETH; } catch {}
  const c = {
    chain: "rhc", ca, pool: rp.pool, fee: rp.fee, sym, dec, wethIsT0,
    supplyFactor: Number(ts) / 1e18,
    chart: `https://dexscreener.com/robinhoodchain/${rp.pool}`,
    buy: env.BUY_URL_RHC || null,
  };
  evmReg[rp.pool.toLowerCase()] = c;
  console.log(`[rhc] watching ${sym}  pool ${short(rp.pool)}  fee ${rp.fee}`);
}
async function handleEvmLog(log) {
  const c = evmReg[(log.address || "").toLowerCase()]; if (!c) return;
  const key = log.transactionHash + ":" + log.logIndex;
  if (evmSeen.has(key)) return;
  const d = log.data.slice(2);
  const a0 = s256(d.slice(0, 64)), a1 = s256(d.slice(64, 128)), sq = BigInt("0x" + d.slice(128, 192));
  const wethDelta = c.wethIsT0 ? a0 : a1, tokDelta = c.wethIsT0 ? a1 : a0;
  if (wethDelta <= 0n) return;                               // WETH into pool = buy (positive delta)
  remember(evmSeen, "evmSeen", key, 6000);
  const spent = Number(abs(wethDelta)) / 1e18;
  const px = await ethUsd(), usd = spent * px;
  if (usd < MIN_USD) return;
  const P = (Number(sq) / 2 ** 96) ** 2;
  const mc = (c.wethIsT0 ? 1 / P : P) * px * c.supplyFactor;
  const tokens = Number(abs(tokDelta)) / 10 ** c.dec;
  let buyer = "0x" + (log.topics[2] || "").slice(26);
  try { const tx = await pub.request({ method: "eth_getTransactionByHash", params: [log.transactionHash] }); if (tx?.from) buyer = tx.from; } catch {}
  await postAlert(c, { spent, usd, tokens, mc, buyer, txUrl: EXPLORER_TX + log.transactionHash, symbolCur: "ETH" });
}
async function watchEvm() {
  try {
    const pools = Object.keys(evmReg);
    if (pools.length) {
      const latest = Number(await scan.getBlockNumber());
      const safeTip = latest - EVM_CONF;                     // never trust the very tip (RPC log-index lag)
      if (safeTip >= 0) {
        if (!state.evmCursor) state.evmCursor = safeTip;     // first ever run: start "now", don't replay history
        let from = Math.max(0, state.evmCursor + 1 - EVM_OVERLAP);   // small overlap; evmSeen dedupes
        if (safeTip - from > 5000) from = safeTip - 5000;    // cap catch-up after long downtime
        if (safeTip >= from) {
          const logs = await scan.request({ method: "eth_getLogs", params: [{ address: pools, topics: [swapTopic], fromBlock: "0x" + from.toString(16), toBlock: "0x" + safeTip.toString(16) }] });
          for (const log of logs) await handleEvmLog(log).catch(() => {});
          state.evmCursor = safeTip; saveState();
        }
      }
    }
  } catch { /* transient RPC hiccup — retry next tick */ }
  setTimeout(watchEvm, EVM_POLL_MS);
}

// ════════════════════════ Solana ════════════════════════
const WSOL = "So11111111111111111111111111111111111111112";
const SOL_RPCS = [...new Set([
  ...String(env.SOL_RPC || "").split(",").map(s => s.trim()),
  "https://api.mainnet-beta.solana.com",
].filter(u => /^https?:\/\//i.test(u)))];
let solRpcIdx = 0;
async function solRpcCall(method, params) {
  for (let i = 0; i < SOL_RPCS.length; i++) {
    const url = SOL_RPCS[(solRpcIdx + i) % SOL_RPCS.length];
    try {
      const j = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then(r => r.json());
      if (j && !j.error) { solRpcIdx = (solRpcIdx + i) % SOL_RPCS.length; return j; }
    } catch {}
  }
  return null;
}
let _solUsd = { v: 0, at: 0 };
async function solUsd() {
  if (_solUsd.v && Date.now() - _solUsd.at < 5 * 60e3) return _solUsd.v;
  try {
    const j = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + WSOL, { headers: { accept: "application/json" } }).then(r => r.json());
    const p = Number(j?.data?.attributes?.price_usd || 0); if (p > 0) _solUsd = { v: p, at: Date.now() };
  } catch {}
  return _solUsd.v || Number(env.SOL_USD || 150);
}
const solReg = {}; // mint -> config
const solArmed = new Set();
async function resolveSolPool(mint) {
  try {
    const j = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + mint + "/pools?page=1", { headers: { accept: "application/json" } }).then(r => r.json());
    const p = (j.data || [])[0]; if (!p) return null;
    const a = p.attributes || {};
    let dec = 9, supply = 0;
    try { const sup = await solRpcCall("getTokenSupply", [mint]); dec = Number(sup?.result?.value?.decimals ?? 9); supply = Number(sup?.result?.value?.uiAmount || 0); } catch {}
    return { pool: a.address, sym: ticker((a.name || "?").split(" / ")[0]), dec, supply };
  } catch { return null; }
}
async function registerSol(mint) {
  mint = mint.trim(); if (!mint) return;
  const rp = await resolveSolPool(mint);
  if (!rp || !rp.pool) { console.error("no Solana pool found for", mint, "(will retry on next boot)"); return; }
  solReg[mint] = { chain: "sol", ca: mint, pool: rp.pool, sym: rp.sym, dec: rp.dec, supplyFactor: rp.supply, chart: `https://dexscreener.com/solana/${mint}`, buy: env.BUY_URL_SOL || null };
  console.log(`[sol] watching ${rp.sym}  pool ${short(rp.pool)}`);
}
async function handleSolTx(c, sig) {
  const key = sig; if (solSeen.has(key)) return;
  const tx = (await solRpcCall("getTransaction", [sig, { maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }]))?.result;
  if (!tx) return;                                           // RPC hasn't indexed it yet — do NOT mark seen, retry next poll
  remember(solSeen, "solSeen", key, 8000);
  if (tx.meta?.err) return;
  const m = tx.meta;
  const rawKeys = tx.transaction.message.accountKeys || [];
  const keys = rawKeys.map(k => (typeof k === "string" ? k : k.pubkey));
  const signers = new Set(rawKeys.filter(k => k && typeof k === "object" && k.signer).map(k => k.pubkey));
  const byOwner = {};
  for (const pb of m.postTokenBalances || []) {
    if (pb.mint !== c.ca) continue;
    const pre = (m.preTokenBalances || []).find(x => x.accountIndex === pb.accountIndex && x.mint === c.ca);
    const d = Number(pb.uiTokenAmount?.uiAmount || 0) - Number(pre?.uiTokenAmount?.uiAmount || 0);
    if (pb.owner) byOwner[pb.owner] = (byOwner[pb.owner] || 0) + d;
  }
  let buyer = null, tokens = 0;
  for (const [owner, d] of Object.entries(byOwner)) if (d > tokens) { tokens = d; buyer = owner; }
  if (!buyer || tokens <= 0) return;                         // sell / non-buy
  if (signers.size && !signers.has(buyer)) return;           // buyer must be a signer (pool PDAs never sign)
  const feePayer = keys[0];
  const nativeDrop = (o) => { const i = keys.indexOf(o); if (i < 0 || !m.preBalances || !m.postBalances) return 0; let d = (m.preBalances[i] - m.postBalances[i]) / 1e9; if (o === feePayer) d -= (m.fee || 0) / 1e9; return Math.max(0, d); };
  const wsolDrop = (o) => { let x = 0; for (const pb of m.postTokenBalances || []) { if (pb.mint !== WSOL || pb.owner !== o) continue; const pre = (m.preTokenBalances || []).find(y => y.accountIndex === pb.accountIndex && y.mint === WSOL); const wd = Number(pre?.uiTokenAmount?.uiAmount || 0) - Number(pb.uiTokenAmount?.uiAmount || 0); if (wd > 0) x += wd; } return x; };
  let solSpent = Math.max(nativeDrop(buyer) + wsolDrop(buyer), nativeDrop(feePayer) + wsolDrop(feePayer));
  if (solSpent <= 0) { let tot = 0; for (const pb of m.postTokenBalances || []) { if (pb.mint !== WSOL) continue; const pre = (m.preTokenBalances || []).find(y => y.accountIndex === pb.accountIndex && y.mint === WSOL); const wd = Number(pre?.uiTokenAmount?.uiAmount || 0) - Number(pb.uiTokenAmount?.uiAmount || 0); if (wd > 0) tot += wd; } solSpent = tot; }
  if (solSpent <= 0) return;
  const px = await solUsd(), usd = solSpent * px;
  if (usd < MIN_USD) return;
  const mc = (tokens > 0 ? usd / tokens : 0) * (c.supplyFactor || 0);
  await postAlert(c, { spent: solSpent, usd, tokens, mc, buyer, txUrl: "https://solscan.io/tx/" + sig, symbolCur: "SOL" });
}
async function watchSol() {
  try {
    for (const c of Object.values(solReg)) {
      const r = await solRpcCall("getSignaturesForAddress", [c.pool, { limit: 20 }]);
      const sigs = (r?.result || []).map(s => s.signature); if (!sigs.length) continue;
      if (!solArmed.has(c.pool) && !state.solSeen.length) {  // very first ever sight: watermark, post nothing
        solArmed.add(c.pool);
        for (const sig of sigs) remember(solSeen, "solSeen", sig, 8000);
        continue;
      }
      solArmed.add(c.pool);
      for (const sig of sigs.slice().reverse()) await handleSolTx(c, sig).catch(() => {});
    }
  } catch {}
  setTimeout(watchSol, SOL_POLL_MS);
}

// ════════════════════════ boot ════════════════════════
(async () => {
  console.log("Multi-chain Buy Bot starting…");
  console.log("RHC RPC order:", RHC_RPCS.join("  >  "));
  console.log("SOL RPC order:", SOL_RPCS.join("  >  "));
  const rhc = String(env.WATCH_RHC || "").split(",").map(s => s.trim()).filter(Boolean);
  const sol = String(env.WATCH_SOL || "").split(",").map(s => s.trim()).filter(Boolean);
  for (const ca of rhc) { await registerEvm(ca); await sleep(300); }
  for (const mint of sol) { await registerSol(mint); await sleep(300); }
  if (!Object.keys(evmReg).length && !Object.keys(solReg).length) {
    console.error("No tokens resolved. Set WATCH_RHC and/or WATCH_SOL in multibuybot.env.");
  }
  console.log(`Watching ${Object.keys(evmReg).length} RHC + ${Object.keys(solReg).length} SOL token(s). min buy $${MIN_USD}.`);
  if (Object.keys(evmReg).length) watchEvm();
  if (Object.keys(solReg).length) watchSol();
})();
