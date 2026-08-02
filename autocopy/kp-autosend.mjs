// ────────────────────────────────────────────────────────────────────────────
// King Petty auto-sender — drops a King Petty NFT on anyone who SELLS $STAG.
//
// Watches the $STAG/WETH pool for sell swaps, and for each NEW seller (once each)
// mints them one King Petty via ownerMint(). The "FU Hater" paper-hands airdrop.
//
// ⚠️ SECURITY: the wallet in OWNER_KEY must be the KingPetty OWNER and its key runs
// on this server. DO NOT use your main bag wallet. Instead transferOwnership() of the
// KingPetty contract to a DEDICATED wallet that holds ONLY gas, and use that key here.
// Worst case if it leaks: someone mints the remaining King Pettys — no access to funds.
//
// Config (env / kp-autosend.env):
//   OWNER_KEY     0x...   (required — KingPetty owner, gas-only wallet)
//   KP_CONTRACT   0xE9cE3119dAa292b4fC3503E1196aBC8adBdfffc9
//   STAG_POOL     0x201b25906859a5d53fb19aa50974f5e124541d0a
//   MIN_USD       min sell size to qualify (default 0 = any sell)
//   ETHUSD        price for the USD filter (default 1860)
//   RH_RPC        comma-separated RPCs (free defaults built in)
//   BACKFILL      "1" to also hit sellers from the last ~50k blocks on first run (default off)
// Run:  pm2 start autocopy/kp-autosend.mjs --name kp-autosend
// ────────────────────────────────────────────────────────────────────────────
import { createPublicClient, createWalletClient, http, fallback, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";

process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e?.message || e));
process.on("uncaughtException",  (e) => console.error("[uncaughtException]",  e?.message || e));

function loadEnv(url) { try { if (!fs.existsSync(url)) return {}; return Object.fromEntries(fs.readFileSync(url,"utf8").trim().split("\n").filter(l=>l.includes("=")&&!l.trim().startsWith("#")).map(l=>{const i=l.indexOf("=");return [l.slice(0,i).trim(), l.slice(i+1).trim().replace(/^["']|["']$/g,"")];})); } catch { return {}; } }
const env = { ...loadEnv(new URL("./kp-autosend.env", import.meta.url)), ...process.env };

const KEY = (env.OWNER_KEY || "").trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(KEY)) { console.error("FATAL: set OWNER_KEY (KingPetty owner, gas-only wallet) in kp-autosend.env"); process.exit(1); }
const KP   = (env.KP_CONTRACT || "0xE9cE3119dAa292b4fC3503E1196aBC8adBdfffc9").trim();
const POOL = (env.STAG_POOL   || "0x201b25906859a5d53fb19aa50974f5e124541d0a").toLowerCase();
const MIN_USD = Number(env.MIN_USD || 0);
const ETHUSD  = Number(env.ETHUSD || 1860);

const RPCS = [...new Set([...(env.RH_RPC||"").split(",").map(s=>s.trim()), "https://rpc.mainnet.chain.robinhood.com", "https://rpc.arrowrpc.com"].filter(u=>/^https?:\/\//.test(u)))];
const chain = { id: 4663, name: "rh", nativeCurrency: { name:"ETH", symbol:"ETH", decimals:18 }, rpcUrls: { default: { http: RPCS } } };
const transport = fallback(RPCS.map(u=>http(u)), { rank:false });
const account = privateKeyToAccount(KEY);
const pub = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account, chain, transport });

const SWAP = keccak256(toHex("Swap(address,address,int256,int256,uint160,uint128,int24)"));
const s256 = h => { let n = BigInt("0x"+h); return n >= 2n**255n ? n - 2n**256n : n; };
const KP_ABI = [{ name:"ownerMint", type:"function", stateMutability:"nonpayable", inputs:[{type:"address"},{type:"uint256"}], outputs:[] },
                { name:"totalMinted", type:"function", stateMutability:"view", inputs:[], outputs:[{type:"uint256"}] }];

// persisted state: cursor + who we've already sent to (never double-send)
const SF = new URL("./kp-autosend.json", import.meta.url);
const st = (()=>{ try { return JSON.parse(fs.readFileSync(SF,"utf8")); } catch { return { cursor:0, sent:[] }; } })();
const sent = new Set((st.sent||[]).map(a=>a.toLowerCase()));
const save = () => { try { const t=new URL(SF.href+".tmp"); fs.writeFileSync(t, JSON.stringify({cursor:st.cursor, sent:[...sent]})); fs.renameSync(t, SF); } catch(e){ console.error("save fail", e.message); } };

async function sendTo(seller) {
  if (sent.has(seller)) return;
  sent.add(seller); save();                              // reserve first so a crash can't double-send
  try {
    const minted = Number(await pub.readContract({ address: KP, abi: KP_ABI, functionName: "totalMinted" }));
    if (minted >= 200) { console.log("SOLD OUT (200/200) — cannot send to", seller); return; }
    const hash = await wallet.writeContract({ address: KP, abi: KP_ABI, functionName: "ownerMint", args: [seller, 1n] });
    console.log(`👑 FU Hater → ${seller}  tx ${hash}`);
  } catch (e) {
    sent.delete(seller); save();                         // failed — allow retry next time
    console.error("send failed to", seller, e?.shortMessage || e?.message || e);
  }
}

async function handleSell(log) {
  const a0 = s256(log.data.slice(2).slice(0,64));         // token0 = WETH → a0 = WETH delta; a0<0 = WETH out = SELL
  if (a0 >= 0n) return;
  const eth = Number(-a0) / 1e18, usd = eth * ETHUSD;
  if (usd < MIN_USD) return;
  let seller;
  try { const tx = await pub.getTransaction({ hash: log.transactionHash }); seller = (tx?.from||"").toLowerCase(); } catch { return; }
  if (!seller) return;
  if (seller === POOL || seller === KP.toLowerCase()) return;
  await sendTo(seller);
}

const CONF = 2, OVERLAP = 5;
async function tick() {
  try {
    const latest = Number(await pub.getBlockNumber());
    const safeTip = latest - CONF;
    if (safeTip >= 0) {
      if (!st.cursor) st.cursor = (env.BACKFILL === "1") ? Math.max(0, safeTip - 50000) : safeTip;
      let from = Math.max(0, st.cursor + 1 - OVERLAP);
      if (safeTip - from > 5000) from = safeTip - 5000;
      if (safeTip >= from) {
        const logs = await pub.request({ method: "eth_getLogs", params: [{ address: POOL, topics: [SWAP],
          fromBlock: "0x"+from.toString(16), toBlock: "0x"+safeTip.toString(16) }] });
        for (const log of logs) await handleSell(log).catch(()=>{});
        st.cursor = safeTip; save();
      }
    }
  } catch { /* transient — retry */ }
  setTimeout(tick, 5000);
}

console.log(`King Petty auto-sender live. owner=${account.address} kp=${KP} pool=${POOL} minUsd=$${MIN_USD}`);
console.log(`already sent to ${sent.size} wallet(s). watching $STAG sells…`);
tick();
