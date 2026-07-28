// launchwatch.mjs — watch a single address on Robinhood Chain (4663) and DM the
// operator the moment it "launches something": deploys a contract, mints a new
// token, or creates a liquidity pool. Zero deps (Node 18+ global fetch + fs).
//
// Runs under pm2 alongside buybot. Reuses the buybot's Telegram token + RPCs.
// Config (all optional, via deploy/.env / buybot.env / process.env):
//   TG_BOT_TOKEN   (required) — same bot token the buybot uses
//   WATCH_ADDR     — address to watch (default = the one requested)
//   LAUNCH_CHAT    — Telegram chat id to alert (default = first ADMIN_IDS)
//   ADMIN_IDS      — falls back to this if LAUNCH_CHAT unset
//   SCAN_RPC       — preferred RPC, tried before the free public ones
//   EXPLORER       — e.g. https://exp.example/  → makes tx/address clickable
//   POLL_MS        — poll interval (default 15000)
import fs from "fs";

process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e?.stack || e?.message || e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e?.stack || e?.message || e));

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
  ...loadEnvFile(new URL("./deploy/.env", import.meta.url)),
  ...loadEnvFile(new URL("./buybot.env", import.meta.url)),
  ...process.env,
};
if (!env.TG_BOT_TOKEN) { console.error("FATAL: no TG_BOT_TOKEN in deploy/.env / buybot.env / process.env"); process.exit(1); }
const BOT = env.TG_BOT_TOKEN;
const WATCH = (env.WATCH_ADDR || "0xD9eC2db5f3D1b236843925949fe5bd8a3836FCcB").toLowerCase();
const CHAT = env.LAUNCH_CHAT || (env.ADMIN_IDS || "6820752140").split(",")[0].trim();
const POLL_MS = Number(env.POLL_MS || 15000);
const EXPLORER = (env.EXPLORER || "").replace(/\/+$/, "");

// ---- RPC failover (free public RHC endpoints first, plus any SCAN_RPC) ----
const RPC_LIST = [...new Set([
  (env.SCAN_RPC || "").trim(),
  "https://rpc.mainnet.chain.robinhood.com",
  "https://rpc.arrowrpc.com",
].filter(Boolean))];

let rpcIdx = 0, reqId = 0;
async function rpc(method, params = []) {
  let lastErr;
  for (let hop = 0; hop < RPC_LIST.length; hop++) {
    const url = RPC_LIST[(rpcIdx + hop) % RPC_LIST.length];
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++reqId, method, params }),
      });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      rpcIdx = (rpcIdx + hop) % RPC_LIST.length; // stick to the endpoint that worked
      return j.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("all RPCs failed");
}

// ---- Telegram ----
const tg = (text, extra = {}) =>
  fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra }),
  }).then(r => r.json()).catch(e => ({ ok: false, e: e.message }));

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const txLink = (h) => EXPLORER ? `<a href="${EXPLORER}/tx/${h}">${esc(h.slice(0, 12))}…</a>` : `<code>${esc(h)}</code>`;
const addrLink = (a) => EXPLORER ? `<a href="${EXPLORER}/address/${a}">${esc(a)}</a>` : `<code>${esc(a)}</code>`;

// ---- known Robinhood Chain launch targets + event signatures ----
const V3_FACTORY = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";
const ROUTER     = "0xcaf681a66d020601342297493863e78c959e5cb2";
const DEX_TARGETS = new Set([V3_FACTORY, ROUTER]);
// topic0 signatures
const T_POOLCREATED = "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118"; // UniV3 PoolCreated
const T_PAIRCREATED = "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9"; // UniV2 PairCreated
const T_TRANSFER    = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"; // ERC20 Transfer
const ZERO_TOPIC    = "0x0000000000000000000000000000000000000000000000000000000000000000";

const STATE_FILE = new URL("./.launchwatch.json", import.meta.url);
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; } }
function saveState(s) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(s)); } catch (e) { console.error("state save:", e.message); } }

const hexNum = (h) => parseInt(h, 16);
const MAX_BLOCKS_PER_TICK = 40; // catch up gently, never hammer the RPC

// Classify one outgoing tx from the watched address. Returns an alert string or null.
async function classify(tx) {
  let rcpt = null;
  try { rcpt = await rpc("eth_getTransactionReceipt", [tx.hash]); } catch {}
  const logs = (rcpt && rcpt.logs) || [];

  // strongest signal: a pool was created in this tx
  const pool = logs.find(l => l.topics?.[0] === T_POOLCREATED || l.topics?.[0] === T_PAIRCREATED);
  if (pool) {
    const poolAddr = rcpt?.contractAddress || (pool.data && "0x" + pool.data.slice(-40));
    return `🚀🌊 <b>LIQUIDITY POOL CREATED</b>\n${WATCH.slice(0,10)}… just opened a pool.\nPool: ${addrLink(poolAddr)}\nTx: ${txLink(tx.hash)}`;
  }

  // a brand-new token minted (Transfer from 0x0) — classic launch
  const mint = logs.find(l => l.topics?.[0] === T_TRANSFER && l.topics?.[1] === ZERO_TOPIC);
  if (mint) {
    return `🚀🪙 <b>TOKEN MINTED</b>\n${WATCH.slice(0,10)}… minted a new token.\nToken: ${addrLink(mint.address)}\nTx: ${txLink(tx.hash)}`;
  }

  // raw contract deployment
  if (tx.to == null && rcpt?.contractAddress) {
    return `🚀📜 <b>CONTRACT DEPLOYED</b>\n${WATCH.slice(0,10)}… deployed a contract.\nAddress: ${addrLink(rcpt.contractAddress)}\nTx: ${txLink(tx.hash)}`;
  }

  // interaction with the DEX factory/router (add-liquidity etc.)
  if (tx.to && DEX_TARGETS.has(tx.to.toLowerCase())) {
    return `🚀🔧 <b>DEX INTERACTION</b>\n${WATCH.slice(0,10)}… hit the DEX (${tx.to.toLowerCase() === V3_FACTORY ? "factory" : "router"}) — possible launch/liquidity.\nTx: ${txLink(tx.hash)}`;
  }

  return null; // ordinary transfer — ignore
}

async function tick(state) {
  const latest = hexNum(await rpc("eth_blockNumber"));
  if (state.lastBlock == null) { state.lastBlock = latest; saveState(state); return; } // start forward-only
  if (latest <= state.lastBlock) return;

  const from = state.lastBlock + 1;
  const to = Math.min(latest, from + MAX_BLOCKS_PER_TICK - 1);
  for (let n = from; n <= to; n++) {
    const blk = await rpc("eth_getBlockByNumber", ["0x" + n.toString(16), true]);
    const txs = (blk && blk.transactions) || [];
    for (const tx of txs) {
      if ((tx.from || "").toLowerCase() !== WATCH) continue;
      try {
        const alert = await classify(tx);
        if (alert) { console.log("ALERT", tx.hash); await tg(alert); }
        else console.log("watched tx (no launch signal)", tx.hash);
      } catch (e) { console.error("classify:", tx.hash, e.message); }
    }
    state.lastBlock = n;
    saveState(state);
  }
  if (to < latest) console.log(`catching up… at ${to}/${latest}`);
}

async function main() {
  const state = loadState();
  console.log(`launchwatch: watching ${WATCH} on RHC (4663)`);
  console.log(`  RPCs: ${RPC_LIST.join("  >  ")}`);
  console.log(`  alert chat: ${CHAT}  poll: ${POLL_MS}ms`);
  const fresh = state.lastBlock == null;
  await tick(state).catch(e => console.error("first tick:", e.message));
  if (fresh) {
    await tg(`👁️ <b>Launch watcher online</b>\nWatching ${addrLink(WATCH)} on Robinhood Chain.\nI'll ping you the instant it deploys a contract, mints a token, or opens a pool.`);
  }
  const loop = async () => {
    try { await tick(state); } catch (e) { console.error("tick:", e.message); }
    setTimeout(loop, POLL_MS);
  };
  setTimeout(loop, POLL_MS);
}
main();
