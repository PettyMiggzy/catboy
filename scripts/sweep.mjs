// scripts/sweep.mjs — consolidate native ETH from many wallets into one address.
// Your own funds, your own wallets. DRY-RUN by default: it only PRINTS what it
// would send. Nothing moves until you pass SEND=1.
//
//   node scripts/sweep.mjs                 # dry run (shows balances + plan)
//   SEND=1 node scripts/sweep.mjs          # actually sweep
//
// Config (env vars OR a sweep.env / autocopy/deploy/.env file next to it):
//   SWEEP_TO      = 0x...   destination wallet (REQUIRED)
//   RPC_URL       = https://rpc.mainnet.chain.robinhood.com   (default)
//   CHAIN_ID      = 4663    (default: Robinhood Chain)
//   ENV_FILE      = path to the file holding the private keys (default: auto-detect)
//   Keys are read from PRIVATE_KEY, PRIVATE_KEYS (comma/space/newline list),
//   or PRIVATE_KEY_1..N — same format the buy bot uses.
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// ---- load an env file (simple KEY=val), non-fatal if missing ----
function loadEnvFile(path) {
  try {
    if (!path || !fs.existsSync(path)) return {};
    return Object.fromEntries(
      fs.readFileSync(path, "utf8").trim().split("\n")
        .filter(l => l.includes("=") && !l.trim().startsWith("#"))
        .map(l => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")]; })
    );
  } catch { return {}; }
}
const candidates = [
  process.env.ENV_FILE,
  new URL("./sweep.env", import.meta.url).pathname,
  new URL("../autocopy/deploy/.env", import.meta.url).pathname,
  new URL("../wallets.env", import.meta.url).pathname,
].filter(Boolean);
let fileEnv = {};
for (const c of candidates) { const e = loadEnvFile(c); if (Object.keys(e).length) { fileEnv = { ...e, ...fileEnv }; } }
const env = { ...fileEnv, ...process.env };

const SWEEP_TO = (env.SWEEP_TO || "").trim();
const RPC_URL = (env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com").trim();
const CHAIN_ID = Number(env.CHAIN_ID || 4663);
const SEND = env.SEND === "1";

if (!/^0x[0-9a-fA-F]{40}$/.test(SWEEP_TO)) {
  console.error("Missing/!valid SWEEP_TO destination. Set SWEEP_TO=0x... (env or sweep.env) and re-run.");
  process.exit(1);
}

// ---- collect private keys (same rules as the buy bot) ----
const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const raw = [];
if (env.PRIVATE_KEY) raw.push(env.PRIVATE_KEY);
if (env.PRIVATE_KEYS) raw.push(...env.PRIVATE_KEYS.split(/[\s,]+/));
for (const [name, value] of Object.entries(env)) {
  if (!value) continue;
  if (/^PRIVATE_KEY_\d+$/.test(name)) raw.push(value);
  else if (/(KEY|WALLET|PK)/i.test(name) && KEY_RE.test(String(value).trim())) raw.push(value);
}
const keys = [...new Set(raw.map(k => { k = String(k).trim(); return k.startsWith("0x") ? k : "0x" + k; }).filter(k => KEY_RE.test(k)))];
if (!keys.length) {
  console.error("No private keys found. Put PRIVATE_KEY_1..N (or PRIVATE_KEYS=...) in sweep.env / ENV_FILE.");
  process.exit(1);
}

const chain = { id: CHAIN_ID, name: "chain", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const pub = createPublicClient({ chain, transport: http(RPC_URL) });

const GAS = 21000n; // plain native transfer
console.log(`Sweep ${keys.length} wallets -> ${SWEEP_TO}`);
console.log(`  chain ${CHAIN_ID} via ${RPC_URL}`);
console.log(`  mode: ${SEND ? "*** LIVE SEND ***" : "DRY RUN (nothing moves)"}\n`);

let gasPrice;
try { gasPrice = await pub.getGasPrice(); } catch (e) { console.error("Could not fetch gas price:", e.shortMessage || e.message); process.exit(1); }
const gasCost = gasPrice * GAS;

let swept = 0n, count = 0, skipped = 0;
for (const pk of keys) {
  const account = privateKeyToAccount(pk);
  let bal;
  try { bal = await pub.getBalance({ address: account.address }); } catch (e) { console.log(`  ${account.address}  ERR balance: ${e.shortMessage || e.message}`); continue; }
  if (bal <= gasCost) { skipped++; continue; } // dust / empty
  const value = bal - gasCost;
  console.log(`  ${account.address}  bal ${formatEther(bal)}  ->  send ${formatEther(value)} ETH`);
  swept += value; count++;
  if (SEND) {
    try {
      const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });
      const hash = await wallet.sendTransaction({ to: SWEEP_TO, value, gas: GAS, gasPrice });
      console.log(`     tx ${hash}`);
    } catch (e) { console.log(`     SEND FAILED: ${e.shortMessage || e.message}`); }
  }
}
console.log(`\n${SEND ? "Swept" : "Would sweep"} ${formatEther(swept)} ETH from ${count} wallets (${skipped} empty/dust skipped).`);
if (!SEND && count) console.log("Re-run with  SEND=1  to actually move it.");
