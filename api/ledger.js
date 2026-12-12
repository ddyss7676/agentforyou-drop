"use strict";
/* Fresh server ledger for YAGENT mini app.
   Fail-closed: requires DATABASE_URL/POSTGRES_URL + BOT_TOKEN env.
   Client balances/amounts are never trusted for rewards. */
const crypto = require("crypto");

const WELCOME = 500000;
const REF_BONUS = 500000;
const CHANNEL = process.env.REQUIRED_CHANNEL || "@yagentcoin";
const MIN_WITHDRAW = 10000000;
const MIN_COLLECT = 10000; // mining collect minimum
const MIN_STAKE_COLLECT = 100; // staking profit collect minimum (500k Bronze stake earns 250/day under the 24h cap)
const ACCRUAL_CAP_SECONDS = 86400; // mining/staking accrue at most 24h unclaimed, then pause
const MIN_STAKE = 500000;
const MIN_SEND = 10000000;
const CARD_MAX_PNG_BYTES = 2000000;
const RESERVATION_TTL = 3600;
const WITHDRAW_WALLET_LOCK_SECONDS = 86400; // 24h withdraw lock after changing the saved address
/* Claim-signer public key (same keypair the bot signs withdraw claims with).
   The bot signs migration / internal-credit / reservation-consume payloads
   with the matching private key; no extra shared secret is needed. */
const SIGNER_PUBKEY_HEX = "b18c3cc36aa7030e37e32bdd44eade73e072fe10933160816372f8017ea0b1ce";
const TON_RECIPIENT = "UQC3w7H74maV3aDvxIhD3DVLuPM1FTtqNUb2zyeAUiZ5gsRp";
const TON_RECIPIENT_RAW = "0:b7c3b1fbe26695dda0efc48843dc354bb8f335153b6a3546f6cf278052267982";
const PACKS = {
  10:{price:0.5,earn:500000,days:7,bonus:0},
  50:{price:2.5,earn:2750000,days:7,bonus:0},
  100:{price:5,earn:6000000,days:15,bonus:50},
  500:{price:25,earn:35000000,days:15,bonus:250},
  1000:{price:50,earn:75000000,days:30,bonus:500},
};
const NFT_TIERS = [
  {key:"common",name:"Common",prize:2000000,odds:77},
  {key:"rare",name:"Rare",prize:10000000,odds:15},
  {key:"epic",name:"Epic",prize:50000000,odds:6},
  {key:"legendary",name:"Legendary",prize:500000000,odds:2},
];
const SPIN_PRIZES = [50000,1000000,2000000,5000000,10000000];
const TG_AGE=[[2768409,2013,11],[7679610,2013,12],[11538514,2014,1],[15835244,2014,2],[23646077,2014,2],[38015510,2014,3],[44634663,2014,5],[46145305,2014,5],[54845238,2014,9],[63263518,2014,10],[101260938,2015,3],[101323197,2015,3],[103151531,2015,6],[103258382,2015,6],[109393468,2015,8],[111220210,2015,8],[112594714,2015,8],[116812045,2015,8],[122600695,2015,8],[124872445,2015,8],[125828524,2015,10],[130029930,2015,10],[133909606,2015,10],[143445125,2015,12],[148670295,2016,1],[152079341,2016,1],[157242073,2016,1],[171295414,2016,3],[181783990,2016,4],[222021233,2016,6],[225034354,2016,6],[278941742,2016,9],[285253072,2016,10],[294851037,2016,11],[297621225,2016,12],[328594461,2016,12],[337808429,2017,2],[341546272,2017,2],[352940995,2017,2],[369669043,2017,3],[400169472,2017,7],[805158066,2019,7],[1974255900,2021,10],[5027000000,2021,12],[5170000000,2022,2],[5351000000,2022,5],[5469000000,2022,8],[5720000000,2022,11],[5870000000,2023,2],[6001000000,2023,5],[6523000000,2023,8],[6647000000,2023,11],[6718000000,2024,2],[7095000000,2024,5],[7358000000,2024,8],[7665000000,2024,11],[7908000000,2025,3],[8190000000,2025,8],[8355000000,2025,11]];

let pool = null, schemaReady = null, deps = {};
function config() {
  return {
    databaseUrl: process.env.DATABASE_URL || process.env.POSTGRES_URL || "",
    botToken: (process.env.BOT_TOKEN || "").trim(),
  };
}
function getPool() {
  if (deps.pool) return deps.pool;
  if (pool) return pool;
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: config().databaseUrl, max: 3,
    ssl: /sslmode=disable/.test(config().databaseUrl) ? false : { rejectUnauthorized: false } });
  return pool;
}
async function ensureSchema(client) {
  if (schemaReady && !deps.pool) return schemaReady;
  const run = (async () => {
    await client.query(`CREATE TABLE IF NOT EXISTS ledger_users(
      telegram_id BIGINT PRIMARY KEY,
      balance BIGINT NOT NULL DEFAULT 0,
      staked BIGINT NOT NULL DEFAULT 0,
      usdt NUMERIC NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      last_mining_collect BIGINT NOT NULL DEFAULT 0,
      tap_day TEXT NOT NULL DEFAULT '',
      tap_earned INTEGER NOT NULL DEFAULT 0,
      tap_last_at BIGINT NOT NULL DEFAULT 0,
      spins_used INTEGER NOT NULL DEFAULT 0,
      refcount INTEGER NOT NULL DEFAULT 0,
      ref_earned BIGINT NOT NULL DEFAULT 0,
      welcome_claimed BOOLEAN NOT NULL DEFAULT FALSE,
      age_claimed BOOLEAN NOT NULL DEFAULT FALSE,
      stake_started BIGINT NOT NULL DEFAULT 0,
      last_stake_collect BIGINT NOT NULL DEFAULT 0,
      nft_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
      nft_free_used BOOLEAN NOT NULL DEFAULT FALSE,
      packs JSONB NOT NULL DEFAULT '[]'::jsonb)`);
    await client.query(`CREATE TABLE IF NOT EXISTS ledger_entries(
      id BIGSERIAL PRIMARY KEY,
      idempotency_key TEXT UNIQUE NOT NULL,
      telegram_id BIGINT NOT NULL,
      type TEXT NOT NULL,
      amount BIGINT NOT NULL DEFAULT 0,
      meta JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at BIGINT NOT NULL)`);
    await client.query(`CREATE TABLE IF NOT EXISTS payment_txs(
      tx_hash TEXT PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      purpose TEXT NOT NULL,
      amount_nano BIGINT NOT NULL,
      created_at BIGINT NOT NULL)`);
    await client.query(`CREATE TABLE IF NOT EXISTS withdraw_reservations(
      id TEXT PRIMARY KEY,
      telegram_id BIGINT NOT NULL,
      wallet TEXT NOT NULL,
      amount BIGINT NOT NULL,
      balance_after BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'reserved',
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL)`);
    /* Agent ID card: one persistent, server-issued number per user.
       The sequence is the only source of numbers and a unique index
       backstops it, so two users can never share a number and a client
       can never pick its own. Users who predate the column are backfilled
       here (before any request transaction, so no row locks are held) in
       join order: created_at, then telegram_id as a stable tiebreak.
       Each UPDATE re-checks agent_no IS NULL, so a concurrent cold start
       that already numbered a row simply skips it. */
    await client.query(`CREATE SEQUENCE IF NOT EXISTS agent_no_seq START WITH 1`);
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS agent_no BIGINT`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS ledger_users_agent_no_uidx
      ON ledger_users(agent_no) WHERE agent_no IS NOT NULL`);
    const missing=(await client.query(
      `SELECT telegram_id FROM ledger_users WHERE agent_no IS NULL
       ORDER BY created_at ASC, telegram_id ASC`)).rows;
    for (const r of missing)
      await client.query(
        `UPDATE ledger_users SET agent_no=nextval('agent_no_seq')
         WHERE telegram_id=$1 AND agent_no IS NULL`,[r.telegram_id]);
    /* Custom username chosen by the user: stored server-side only, unique
       case-insensitively. The expression unique index is the authority on
       races — two concurrent claims of the same name cannot both win. */
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS username TEXT`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS ledger_users_username_uidx
      ON ledger_users(lower(username)) WHERE username IS NOT NULL`);
    /* Saved GRAM withdraw address: withdrawals may only go to this wallet.
       Changing it locks withdrawals for 24 hours (withdraw_locked_until,
       epoch seconds), so a hijacked account cannot instantly redirect a
       withdraw. Existing users start with no saved address and must save
       one in Profile before their next withdraw. */
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS withdraw_wallet TEXT`);
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS withdraw_locked_until BIGINT NOT NULL DEFAULT 0`);
    /* 24-hour claim cap for mining + staking profit: accrual pauses after
       24h unclaimed until claimed. Fair transition: a user who already had
       more than 24h unclaimed when this shipped keeps the FULL amount
       accrued at that moment, frozen in mining_frozen_accrued /
       stake_frozen_accrued (integer YAGENT, the claimable floor) and paused
       until their first claim — later rate changes (hash pack expiry or
       purchase, staking tier change) cannot inflate or deflate it. The
       freeze is applied exactly once per pre-existing row:
       accrual_cap_migrated starts FALSE only for rows that predate the
       column (new rows are inserted with TRUE), and the UPDATE re-checks
       FALSE, so concurrent cold starts cannot double-freeze or re-freeze
       a user who crosses 24h after deploy. Users under 24h at deploy get
       no frozen amount and simply pause at their own 24h mark. */
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS mining_frozen_accrued BIGINT`);
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS stake_frozen_accrued BIGINT`);
    await client.query(`ALTER TABLE ledger_users ADD COLUMN IF NOT EXISTS accrual_cap_migrated BOOLEAN NOT NULL DEFAULT FALSE`);
    const capNow=Math.floor((deps.nowMs?deps.nowMs():Date.now())/1000);
    const unmigrated=(await client.query(
      `SELECT telegram_id, created_at, last_mining_collect, staked,
              stake_started, last_stake_collect, packs
       FROM ledger_users WHERE accrual_cap_migrated = FALSE`)).rows;
    for (const r of unmigrated) {
      const mineStart=Number(r.last_mining_collect)||Number(r.created_at)||capNow;
      const mineElapsed=Math.max(0,capNow-mineStart);
      const miningFrozen=mineElapsed>ACCRUAL_CAP_SECONDS
        ? Math.floor(earnRate(r,capNow)*mineElapsed/86400) : null;
      const staked=Number(r.staked||0);
      const stakeStart=Number(r.last_stake_collect)||Number(r.stake_started)||capNow;
      const stakeElapsed=Math.max(0,capNow-stakeStart);
      const stakeFrozen=(staked>0 && stakeElapsed>ACCRUAL_CAP_SECONDS)
        ? Math.floor(staked*levelOf(staked)[1]*stakeElapsed/86400) : null;
      await client.query(
        `UPDATE ledger_users SET mining_frozen_accrued=$2,
           stake_frozen_accrued=$3, accrual_cap_migrated=TRUE
         WHERE telegram_id=$1 AND accrual_cap_migrated = FALSE`,
        [r.telegram_id,miningFrozen,stakeFrozen]);
    }
    /* Hosted Agent ID card image: the PNG is rendered client-side (canvas),
       uploaded once per user, and served back as a real https URL from
       /api/card. Telegram Android webviews show no Save menu for blob:
       images and their DownloadManager cannot fetch blob: URLs at all, so
       a real URL is what makes the card actually saveable on a phone. The
       code is stable per user so the URL stays valid after re-uploads. */
    await client.query(`CREATE TABLE IF NOT EXISTS agent_cards(
      telegram_id BIGINT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      png BYTEA NOT NULL,
      updated_at BIGINT NOT NULL)`);
    /* Per-user history indexes (load test 2026-12-12): without these,
       fetchHistory seq-scans ledger_entries / withdraw_reservations and
       slows down for everyone as the tables grow. (telegram_id, type,
       id DESC) serves both history queries: the tap query reads its own
       type slice newest-first, and the main query merges bounded slices
       per type instead of scanning past thousands of tap rows.
       (telegram_id, created_at DESC, id DESC) serves withdraw history;
       its telegram_id prefix also bounds the expired-reservation refund
       scan to the user's own rows, so no separate status index is needed.
       Plain CREATE INDEX (not CONCURRENTLY): tables are tiny today and
       ensureSchema must stay transaction-safe; IF NOT EXISTS makes every
       later cold start a no-op. */
    await client.query(`CREATE INDEX IF NOT EXISTS ledger_entries_user_type_id_idx
      ON ledger_entries(telegram_id, type, id DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS withdraw_reservations_user_created_idx
      ON withdraw_reservations(telegram_id, created_at DESC, id DESC)`);
  })();
  if (!deps.pool) schemaReady = run;
  return run;
}
function validateInitData(initData, botToken, nowSec) {
  if (!initData || typeof initData !== "string" || initData.length > 8192) throw httpErr(401,"invalid_init_data","Open this from Telegram.");
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") || "";
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw httpErr(401,"invalid_init_data","Invalid Telegram session.");
  params.delete("hash");
  const check = [...params.entries()].sort(([a],[b])=>a.localeCompare(b))
    .map(([k,v])=>`${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256","WebAppData").update(botToken).digest();
  const calc = crypto.createHmac("sha256",secret).update(check).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash.toLowerCase())))
    throw httpErr(401,"invalid_init_data","Invalid Telegram session.");
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.abs(nowSec - authDate) > 86400)
    throw httpErr(401,"stale_init_data","Telegram session expired. Reopen the mini app.");
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { user = null; }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0)
    throw httpErr(401,"invalid_init_data","Invalid Telegram user.");
  return user;
}
function httpErr(status, code, message) { const e = new Error(message); e.status=status; e.code=code; return e; }
/* Telegram Login Widget auth (web version): the widget returns user fields
   plus a hash signed with SHA256(bot token) as the HMAC key. */
function validateTelegramLogin(auth, botToken, nowSec) {
  if (!auth || typeof auth!=="object" || Array.isArray(auth))
    throw httpErr(401,"invalid_login","Invalid Telegram login.");
  const hash = String(auth.hash||"");
  if (!/^[0-9a-f]{64}$/i.test(hash))
    throw httpErr(401,"invalid_login","Invalid Telegram login.");
  const check=Object.keys(auth).filter(k=>k!=="hash")
    .sort().map(k=>`${k}=${auth[k]}`).join("\n");
  const secret=crypto.createHash("sha256").update(botToken).digest();
  const calc=crypto.createHmac("sha256",secret).update(check).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash.toLowerCase())))
    throw httpErr(401,"invalid_login","Invalid Telegram login.");
  const authDate=Number(auth.auth_date||0);
  if (!authDate || Math.abs(nowSec-authDate)>3600)
    throw httpErr(401,"stale_login","Telegram login expired. Please log in again.");
  const id=Number(auth.id);
  if (!Number.isSafeInteger(id) || id<=0)
    throw httpErr(401,"invalid_login","Invalid Telegram user.");
  return {id, username:auth.username||"", first_name:auth.first_name||"",
    photo_url:auth.photo_url||""};
}
function webSessionKey(botToken) {
  return crypto.createHash("sha256").update(botToken+":yagent-web-session").digest();
}
function issueWebSession(user, botToken, nowSec) {
  const payload=Buffer.from(JSON.stringify({uid:user.id, username:user.username||"",
    first_name:user.first_name||"", photo_url:user.photo_url||"",
    exp:nowSec+7*86400})).toString("base64url");
  const sig=crypto.createHmac("sha256",webSessionKey(botToken)).update(payload).digest("base64url");
  return payload+"."+sig;
}
function validateWebSession(token, botToken, nowSec) {
  if (typeof token!=="string" || token.length>4096)
    throw httpErr(401,"invalid_session","Web session expired. Please log in again.");
  const [payload,sig]=token.split(".");
  if (!payload || !sig)
    throw httpErr(401,"invalid_session","Web session expired. Please log in again.");
  const calc=crypto.createHmac("sha256",webSessionKey(botToken)).update(payload).digest("base64url");
  const a=Buffer.from(calc), b=Buffer.from(sig);
  if (a.length!==b.length || !crypto.timingSafeEqual(a,b))
    throw httpErr(401,"invalid_session","Web session expired. Please log in again.");
  let obj;
  try { obj=JSON.parse(Buffer.from(payload,"base64url").toString("utf8")); }
  catch { throw httpErr(401,"invalid_session","Web session expired. Please log in again."); }
  if (!obj || !Number.isSafeInteger(obj.uid) || obj.uid<=0 || !(obj.exp>nowSec))
    throw httpErr(401,"invalid_session","Web session expired. Please log in again.");
  return {id:obj.uid, username:obj.username||"", first_name:obj.first_name||"",
    photo_url:obj.photo_url||""};
}
function verifySigner(domain, payloadB64, sigHex) {
  if (typeof payloadB64!=="string" || payloadB64.length>8192 ||
      !/^[A-Za-z0-9_-]+$/.test(payloadB64) ||
      typeof sigHex!=="string" || !/^[0-9a-f]{128}$/i.test(sigHex))
    throw httpErr(401,"bad_signature","Invalid signed payload.");
  const pubDer = Buffer.concat([
    Buffer.from("302a300506032b6570032100","hex"),
    Buffer.from(deps.signerPubkeyHex||SIGNER_PUBKEY_HEX,"hex")]);
  const key = crypto.createPublicKey({key:pubDer,format:"der",type:"spki"});
  const ok = crypto.verify(null, Buffer.from(domain+"."+payloadB64),
    key, Buffer.from(sigHex,"hex"));
  if (!ok) throw httpErr(401,"bad_signature","Invalid signed payload.");
  let obj;
  try { obj = JSON.parse(Buffer.from(payloadB64,"base64url").toString("utf8")); }
  catch { throw httpErr(400,"bad_payload","Invalid signed payload."); }
  if (!obj || typeof obj!=="object") throw httpErr(400,"bad_payload","Invalid signed payload.");
  return obj;
}
function validWallet(addr) {
  if (!/^(UQ|EQ)[A-Za-z0-9_-]{46}$/.test(addr||"")) return false;
  const raw = Buffer.from(addr.replace(/-/g,"+").replace(/_/g,"/"),"base64");
  if (raw.length!==36 || (raw[0]!==0x11 && raw[0]!==0x51)) return false;
  let crc=0;
  for (let i=0;i<34;i++){ crc ^= raw[i]<<8;
    for (let j=0;j<8;j++) crc = (crc & 0x8000) ? ((crc<<1)^0x1021)&0xFFFF : (crc<<1)&0xFFFF; }
  return crc === ((raw[34]<<8)|raw[35]);
}
/* Raw account ("workchain:hex") behind a friendly UQ/EQ address, or null
   when the address is invalid. UQ (non-bounceable) and EQ (bounceable)
   forms of the same wallet decode to the same raw account, so address
   comparisons must use this — never string equality. */
function walletRaw(addr) {
  if (!validWallet(addr)) return null;
  const raw = Buffer.from(addr.replace(/-/g,"+").replace(/_/g,"/"),"base64");
  let wc = raw[1]; if (wc > 127) wc -= 256;
  return wc + ":" + raw.subarray(2,34).toString("hex");
}
function clampInt(v, lo, hi) {
  const n = Math.floor(Number(v));
  return Number.isSafeInteger(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}
function todayWIB(nowMs) {
  return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Jakarta"}).format(new Date(nowMs));
}
function levelOf(st) {
  if (st >= 250000000) return ["Platinum",0.002];
  if (st >= 50000000) return ["Gold",0.0015];
  if (st >= 5000000) return ["Silver",0.001];
  return ["Bronze",0.0005];
}
function activePacks(u, now) { return (u.packs||[]).filter(p=>Number(p.exp)>now); }
function earnRate(u, now) { return 50000 + activePacks(u,now).reduce((s,p)=>s+Number(p.earn||0),0); }
function hashNow(u, now) { return 1 + activePacks(u,now).reduce((s,p)=>s+Number(p.hp||0),0); }
function miningStart(u, now) {
  return Number(u.last_mining_collect) || Number(u.created_at) || now;
}
function stakeStart(u, now) {
  return Number(u.last_stake_collect) || Number(u.stake_started) || now;
}
function frozenAmount(v) {
  return (v===null || v===undefined || v==="") ? null : Number(v);
}
/* Claimable mining: a frozen transition amount wins outright (paused,
   rate-proof); otherwise 24h of accrual at most, then it stops growing
   until claimed. Claiming clears the frozen amount and restarts the
   24h timer from the claim moment. */
function miningAccrued(u, now) {
  const frozen=frozenAmount(u.mining_frozen_accrued);
  if (frozen!==null) return frozen;
  const elapsed=Math.min(ACCRUAL_CAP_SECONDS, Math.max(0, now-miningStart(u,now)));
  return earnRate(u,now) * elapsed / 86400;
}
function stakeAccrued(u, now) {
  const frozen=frozenAmount(u.stake_frozen_accrued);
  if (frozen!==null) return frozen;
  const st = Number(u.staked||0); if (!st) return 0;
  const [,rate] = levelOf(st);
  const elapsed=Math.min(ACCRUAL_CAP_SECONDS, Math.max(0, now-stakeStart(u,now)));
  return st * rate * elapsed / 86400;
}
function ageYears(id, nowMs) {
  const now = new Date(nowMs), nowM = now.getFullYear()*12 + now.getMonth()+1;
  let m;
  if (id < TG_AGE[0][0]) m = 2013*12+8;
  else if (id >= TG_AGE[TG_AGE.length-1][0]) {
    const p0=TG_AGE[TG_AGE.length-2], p1=TG_AGE[TG_AGE.length-1];
    const rate=((p1[1]*12+p1[2])-(p0[1]*12+p0[2]))/(p1[0]-p0[0]);
    m=Math.min(nowM, Math.round((p1[1]*12+p1[2])+(id-p1[0])*rate));
  } else {
    for (let i=1;i<TG_AGE.length;i++) if (id<=TG_AGE[i][0]) {
      const a=TG_AGE[i-1], b=TG_AGE[i], f=(id-a[0])/(b[0]-a[0]);
      m=Math.round((a[1]*12+a[2])+f*((b[1]*12+b[2])-(a[1]*12+a[2]))); break;
    }
  }
  return Math.floor(Math.max(0, nowM-m)/12);
}
function ageReward(years){return years>=5?2500000:years===4?2000000:years===3?1500000:years===2?1000000:years===1?500000:100000;}
function spinPrize(r) {
  if (r<0.60) return [0,SPIN_PRIZES[0]];
  if (r<0.85) return [1,SPIN_PRIZES[1]];
  if (r<0.95) return [2,SPIN_PRIZES[2]];
  if (r<0.99) return [3,SPIN_PRIZES[3]];
  return [4,SPIN_PRIZES[4]];
}
function nftTier(r100) {
  let roll=r100;
  for (const t of NFT_TIERS) { if (roll<t.odds) return t; roll-=t.odds; }
  return NFT_TIERS[0];
}
function agentIdOf(u) {
  const n=Number(u&&u.agent_no||0);
  return n>0 ? "YAGENT-"+String(n).padStart(6,"0") : "";
}
/* Custom username rules, enforced server-side (the client is never trusted):
   3-20 chars, letters/digits/underscore, must start with a letter, no double
   or trailing underscore. Impersonation names and clear profanity are
   reserved; comparison ignores case and underscores, so "y_agent" and
   "YAGENT" are both caught. Returns {name} or {code, message}. */
const RESERVED_USERNAMES=new Set(["admin","administrator","yagent","yagentcoin",
  "official","support","team","moderator","mod","system","telegram",
  "theagentyoubot","theagent","agentforyou","help","helpdesk","staff","root",
  "owner","founder","yagentofficial","officialyagent","yagentteam",
  "yagentsupport","yagentadmin","yagentmod","agentforyouofficial",
  "agentforyouteam","agentforyousupport","telegramofficial","sysadmin",
  "superadmin","webmaster","security","verified","yagentverified"]);
const BANNED_USERNAME_PARTS=["fuck","bitch","cunt","nigger","nigga","faggot",
  "asshole","pussy","whore","porn","nazi","hitler","kontol","memek","ngentot",
  "jancok","bangsat","bajingan"];
function checkUsernameFormat(raw) {
  if (typeof raw!=="string")
    return {code:"username_invalid",message:"Enter a username first."};
  const name=raw.trim().replace(/^@/,"");
  if (name.length<3 || name.length>20)
    return {code:"username_invalid",message:"Username must be 3-20 characters."};
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name))
    return {code:"username_invalid",
      message:"Use letters, numbers and underscores only, and start with a letter."};
  if (name.includes("__") || name.endsWith("_"))
    return {code:"username_invalid",
      message:"No double underscores, and the username cannot end with an underscore."};
  const flat=name.toLowerCase().replace(/_/g,"");
  if (RESERVED_USERNAMES.has(flat) || BANNED_USERNAME_PARTS.some(w=>flat.includes(w)))
    return {code:"username_reserved",message:"That username is reserved. Pick another one."};
  return {name};
}
/* Issue this user's Agent number once. Only ever touches the caller's own
   row inside a request transaction, so concurrent requests cannot
   deadlock on each other's rows; the sequence keeps numbers unique. */
async function assignAgentNo(client, uid) {
  const r=await client.query(
    `UPDATE ledger_users SET agent_no=nextval('agent_no_seq')
     WHERE telegram_id=$1 AND agent_no IS NULL RETURNING agent_no`,[uid]);
  return r.rows[0] ? Number(r.rows[0].agent_no) : 0;
}
function publicState(u, now) {
  const bal=Number(u.balance||0), st=Number(u.staked||0);
  const [lvl,rate]=levelOf(st);
  const tapDay=todayWIB(now*1000);
  return {
    bal, st, usdt:Number(u.usdt||0), claimed:u.welcome_claimed?1:0, ch:0,
    age_claimed:u.age_claimed?1:0, lvl, daily:st*rate, acc:stakeAccrued(u,now),
    welcome:WELCOME, tap_earned:u.tap_day===tapDay?Number(u.tap_earned||0):0, tap_day:tapDay,
    spins_used:Number(u.spins_used||0), refcount:Number(u.refcount||0),
    ref_earned:Number(u.ref_earned||0), synced_ref:Number(u.ref_earned||0),
    nft_counts:u.nft_counts||{}, nft_free_used:u.nft_free_used?1:0,
    packs:activePacks(u,now), hash:hashNow(u,now), earn_rate:earnRate(u,now),
    mine_last:miningStart(u,now),
    mine_accrued:miningAccrued(u,now),
    /* 24h claim cap, mirrored exactly by the client: frozen amount when
       the transition freeze applies (else null), the epoch second the
       window closes, and whether earning is already paused. */
    mine_frozen_accrued:frozenAmount(u.mining_frozen_accrued),
    mine_cap_at:miningStart(u,now)+ACCRUAL_CAP_SECONDS,
    mine_paused:(frozenAmount(u.mining_frozen_accrued)!==null ||
      now>=miningStart(u,now)+ACCRUAL_CAP_SECONDS)?1:0,
    stake_ts:Number(u.stake_started||0), last_collect:Number(u.last_stake_collect||0),
    stake_frozen_accrued:frozenAmount(u.stake_frozen_accrued),
    stake_cap_at:(st>0||frozenAmount(u.stake_frozen_accrued)!==null)
      ? stakeStart(u,now)+ACCRUAL_CAP_SECONDS : 0,
    stake_paused:((st>0||frozenAmount(u.stake_frozen_accrued)!==null) &&
      (frozenAmount(u.stake_frozen_accrued)!==null ||
       now>=stakeStart(u,now)+ACCRUAL_CAP_SECONDS))?1:0,
    agent_no:Number(u.agent_no||0), agent_id:agentIdOf(u), username:u.username||"",
    withdraw_wallet:u.withdraw_wallet||"",
    withdraw_locked_until:Number(u.withdraw_locked_until||0),
    joined_at:Number(u.created_at||0),
    server_time:now,
  };
}
async function telegramCall(method, params) {
  if (deps.telegramCall) return deps.telegramCall(method, params);
  const r = await fetch(`https://api.telegram.org/bot${config().botToken}/${method}`, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(params)});
  return r.json();
}
async function checkChannel(uid) {
  if (!CHANNEL) return true;
  const d = await telegramCall("getChatMember",{chat_id:CHANNEL,user_id:uid});
  const st = d && d.result && d.result.status;
  return ["member","administrator","creator"].includes(st);
}
async function verifyPayment(txHash, amountNano, now) {
  if (!/^[0-9a-fA-F]{64}$/.test(txHash||""))
    throw httpErr(400,"payment_required","Payment transaction not found yet. Wait a few seconds and try again.");
  let data;
  if (deps.tonapiEvents) data = await deps.tonapiEvents();
  else {
    const r = await fetch(`https://tonapi.io/v2/accounts/${TON_RECIPIENT}/events?limit=50`);
    if (!r.ok) throw httpErr(502,"payment_check_failed","Payment verification is unavailable right now.");
    data = await r.json();
  }
  const want = txHash.toLowerCase();
  for (const ev of data.events||[]) {
    const ids=[String(ev.event_id||"").toLowerCase(),
      ...(ev.actions||[]).flatMap(a=>(a.base_transactions||[]).map(x=>String(x).toLowerCase()))];
    if (!ids.includes(want)) continue;
    const ts=Number(ev.timestamp||0);
    if (!ts || now-ts>3600 || ts-now>300)
      throw httpErr(400,"payment_stale","Payment transaction is too old.");
    for (const a of ev.actions||[]) {
      if (a.type!=="TonTransfer") continue;
      const t=a.TonTransfer||{};
      const recipient=((t.recipient||{}).address||"").toLowerCase();
      if (recipient===TON_RECIPIENT_RAW && String(t.amount)===String(amountNano))
        return true;
    }
    throw httpErr(400,"payment_mismatch","Payment amount or recipient does not match.");
  }
  throw httpErr(400,"payment_not_found","Payment transaction not found yet. Wait a few seconds and try again.");
}

/* Server-authoritative Transaction History: the same rows for the
   Telegram mini app and the web version, from ledger_entries (every
   mutating action already records one) plus withdraw_reservations.
   Only the authenticated user's own rows; meta is whitelisted so no
   counterparty telegram_id or other internal field ever leaves.
   Tap batches are collapsed per WIB day so they cannot push every
   other transaction out of the 50-row window. */
const HISTORY_TYPES=["welcome","age","mining_collect","tap","spin","stake",
  "stake_collect","unstake","nft_draw","nft_burn","hash_buy",
  "withdraw_reserve","migration","swap","transfer","transfer_in",
  "referral","withdraw_refund"];
const HISTORY_META_KEYS=["amount","to_username","to_agent_id","from_display",
  "from_agent_id","tier","name","prize","hp","earn","days","bonus","price",
  "wallet","usdt","accrued","balance","staked","index"];
function historyMeta(meta){
  const out={};
  for (const k of HISTORY_META_KEYS)
    if (meta && meta[k]!==undefined && meta[k]!==null) out[k]=meta[k];
  return out;
}
async function fetchHistory(client, uid){
  const main=(await client.query(
    `/*hist-main*/ SELECT id, idempotency_key, type, amount, meta, created_at
     FROM ledger_entries
     WHERE telegram_id=$1 AND type=ANY($2::text[]) AND type<>'tap'
     ORDER BY id DESC LIMIT 50`,[uid,HISTORY_TYPES])).rows;
  const taps=(await client.query(
    `/*hist-tap*/ SELECT id, amount, created_at FROM ledger_entries
     WHERE telegram_id=$1 AND type='tap' ORDER BY id DESC LIMIT 1000`,[uid])).rows;
  const byDay=new Map();
  for (const r of taps){
    const day=todayWIB(Number(r.created_at)*1000);
    const cur=byDay.get(day);
    if (cur){ cur.amount+=Number(r.amount); cur.meta.batches++; }
    else byDay.set(day,{id:Number(r.id),key:"tap:"+day,type:"tap",
      amount:Number(r.amount),meta:{batches:1},created_at:Number(r.created_at)});
  }
  const rows=main.map(r=>({id:Number(r.id),key:r.idempotency_key,type:r.type,
      amount:Number(r.amount),meta:historyMeta(r.meta),
      created_at:Number(r.created_at)}))
    .concat([...byDay.values()])
    .sort((a,b)=>(b.created_at-a.created_at)||(b.id-a.id))
    .slice(0,50)
    .map(({id,...rest})=>rest);
  const withdrawals=(await client.query(
    `/*hist-withdraw*/ SELECT id, amount, wallet, status, created_at, expires_at
     FROM withdraw_reservations WHERE telegram_id=$1
     ORDER BY created_at DESC, id DESC LIMIT 20`,[uid])).rows
    .map(r=>({id:r.id,amount:Number(r.amount),wallet:r.wallet,status:r.status,
      created_at:Number(r.created_at),expires_at:Number(r.expires_at)}));
  return {history:rows,withdrawals};
}
function attachHistory(result, h){
  result.history=h.history;
  result.withdrawals=h.withdrawals;
  /* Back-compat: older clients merge result.transfers for Received. */
  result.transfers=h.history.filter(r=>r.type==="transfer_in").slice(0,20)
    .map(r=>({key:r.key,amount:r.amount,created_at:r.created_at,
      from_display:(r.meta||{}).from_display||"",
      from_agent_id:(r.meta||{}).from_agent_id||""}));
  return result;
}

/* Bot-only actions, authenticated by the claim signer's Ed25519 signature
   (the bot holds the private key; no DATABASE_URL or extra secret in bot). */
async function handleBot(body, action, now) {
  const client = await getPool().connect();
  try {
    await ensureSchema(client);
    await client.query("BEGIN");
    let out;
    if (action==="bot_consume_reservation" || action==="bot_refund_reservation") {
      const p = verifySigner("yagent-reservation-v1", body.payload, body.sig);
      if (!/^[0-9a-f]{32}$/.test(p.id||"") || !Number.isSafeInteger(p.uid) ||
          Math.abs(now - Number(p.exp||0)) > 600)
        throw httpErr(401,"bad_payload","Invalid reservation request.");
      const r = (await client.query(
        "SELECT * FROM withdraw_reservations WHERE id=$1 FOR UPDATE",[p.id])).rows[0];
      if (!r) throw httpErr(404,"reservation_not_found","Withdraw reservation not found.");
      if (Number(r.telegram_id)!==p.uid)
        throw httpErr(403,"reservation_owner","Withdraw reservation belongs to another user.");
      if (action==="bot_consume_reservation") {
        if (r.status==="reserved" && Number(r.expires_at)<now)
          throw httpErr(410,"reservation_expired","Withdraw reservation expired. Tap Withdraw in the mini app again.");
        if (r.status==="refunded")
          throw httpErr(410,"reservation_refunded","Withdraw reservation was refunded. Tap Withdraw in the mini app again.");
        if (r.status==="reserved")
          await client.query("UPDATE withdraw_reservations SET status='consumed' WHERE id=$1",[p.id]);
        out = {ok:true, reservation:{id:r.id, uid:Number(r.telegram_id), wallet:r.wallet,
          amount:Number(r.amount), balance_after:Number(r.balance_after),
          status:"consumed", already:r.status==="consumed"}};
      } else {
        if (r.status!=="refunded") {
          await client.query("UPDATE withdraw_reservations SET status='refunded' WHERE id=$1",[p.id]);
          await client.query("UPDATE ledger_users SET balance=balance+$2 WHERE telegram_id=$1",
            [r.telegram_id, Number(r.amount)]);
          await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
            VALUES($1,$2,'withdraw_refund',$3,'{}'::jsonb,$4) ON CONFLICT (idempotency_key) DO NOTHING`,
            ["reservation-refund-"+r.id, r.telegram_id, Number(r.amount), now]);
        }
        out = {ok:true, reservation:{id:r.id, status:"refunded"}};
      }
    } else if (action==="bot_credit") {
      const p = verifySigner("yagent-bot-credit-v1", body.payload, body.sig);
      const caps = {referral:REF_BONUS, withdraw_refund:1000000000000};
      if (!Number.isSafeInteger(p.uid) || p.uid<=0 || !(p.type in caps) ||
          !Number.isSafeInteger(p.amount) || p.amount<1 || p.amount>caps[p.type] ||
          !/^[A-Za-z0-9_-]{8,128}$/.test(p.idem||"") ||
          Math.abs(now - Number(p.exp||0)) > 86400)
        throw httpErr(400,"bad_payload","Invalid credit request.");
      await client.query(
        `INSERT INTO ledger_users(telegram_id,created_at,last_mining_collect,accrual_cap_migrated)
         VALUES($1,$2,$2,TRUE) ON CONFLICT (telegram_id) DO NOTHING`,[p.uid,now]);
      await assignAgentNo(client, p.uid);
      const ins = await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
        VALUES($1,$2,$3,$4,'{}'::jsonb,$5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [p.idem, p.uid, p.type, p.amount, now]);
      if (ins.rows.length) {
        if (p.type==="referral")
          await client.query(`UPDATE ledger_users SET balance=balance+$2,refcount=refcount+1,
            ref_earned=ref_earned+$2 WHERE telegram_id=$1`,[p.uid,p.amount]);
        else
          await client.query("UPDATE ledger_users SET balance=balance+$2 WHERE telegram_id=$1",[p.uid,p.amount]);
      }
      out = {ok:true, applied:ins.rows.length>0};
    } else if (action==="bot_stats") {
      const p = verifySigner("yagent-stats-v1", body.payload, body.sig);
      if (Math.abs(now - Number(p.exp||0)) > 600)
        throw httpErr(401,"bad_payload","Invalid stats request.");
      const r = (await client.query(`SELECT COUNT(*)::int AS users,
        COUNT(*) FILTER (WHERE welcome_claimed)::int AS welcome_claimed,
        COUNT(*) FILTER (WHERE age_claimed)::int AS age_claimed,
        COALESCE(SUM(balance),0)::bigint AS total_balance,
        COALESCE(SUM(staked),0)::bigint AS total_staked
        FROM ledger_users`)).rows[0];
      out = {ok:true, stats:{users:Number(r.users),
        welcome_claimed:Number(r.welcome_claimed), age_claimed:Number(r.age_claimed),
        total_balance:Number(r.total_balance), total_staked:Number(r.total_staked)}};
    } else {
      throw httpErr(400,"unknown_action","Unknown action.");
    }
    await client.query("COMMIT");
    return out;
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

async function handle(body) {
  const cfg=config();
  if (!cfg.databaseUrl || !cfg.botToken)
    throw httpErr(503,"ledger_not_configured",
      "Server ledger is not configured yet. Balances and earnings are paused until the database is connected.");
  const now = Math.floor((deps.nowMs?deps.nowMs():Date.now())/1000);
  let action=String((body&&body.action)||"state");
  if (action.startsWith("bot_")) return handleBot(body, action, now);
  let user, webSessionOut=null;
  if (action==="web_login") {
    user=validateTelegramLogin(body && body.webAuth, cfg.botToken, now);
    webSessionOut=issueWebSession(user, cfg.botToken, now);
    action="state";
  } else if (body && body.webSession) {
    user=validateWebSession(body.webSession, cfg.botToken, now);
  } else {
    user=validateInitData(body && body.initData, cfg.botToken, now);
  }
  const uid=user.id;
  const idem=String((body&&body.idempotencyKey)||"");
  /* Username / saved-wallet reads/writes are profile settings, not ledger
     movements: no idempotency entry is recorded for them. */
  const plain=["state","username_check","set_username","set_withdraw_wallet","transfer_preview","card_upload"].includes(action);
  if (!plain && !/^[A-Za-z0-9_-]{8,128}$/.test(idem))
    throw httpErr(400,"bad_idempotency_key","Missing request key. Try again.");
  const client=await getPool().connect();
  try {
    await ensureSchema(client);
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ledger_users(telegram_id,created_at,last_mining_collect,accrual_cap_migrated)
       VALUES($1,$2,$2,TRUE) ON CONFLICT (telegram_id) DO NOTHING`,[uid,now]);
    let u=(await client.query("SELECT * FROM ledger_users WHERE telegram_id=$1 FOR UPDATE",[uid])).rows[0];
    if (!u.agent_no) u.agent_no=await assignAgentNo(client, uid);
    /* Refund this user's expired, unconsumed withdraw reservations once. */
    const expired=(await client.query(
      `SELECT id,amount FROM withdraw_reservations
       WHERE telegram_id=$1 AND status='reserved' AND expires_at<$2 FOR UPDATE`,[uid,now])).rows;
    for (const r of expired) {
      await client.query("UPDATE withdraw_reservations SET status='refunded' WHERE id=$1",[r.id]);
      await client.query("UPDATE ledger_users SET balance=balance+$2 WHERE telegram_id=$1",[uid,Number(r.amount)]);
      await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
        VALUES($1,$2,'withdraw_refund',$3,'{}'::jsonb,$4) ON CONFLICT (idempotency_key) DO NOTHING`,
        ["reservation-refund-"+r.id, uid, Number(r.amount), now]);
    }
    if (expired.length)
      u=(await client.query("SELECT * FROM ledger_users WHERE telegram_id=$1",[uid])).rows[0];
    if (!plain) {
      const prev=(await client.query(
        "SELECT type,amount,meta FROM ledger_entries WHERE idempotency_key=$1",[idem])).rows[0];
      if (prev) {
        const result=attachHistory({...prev.meta}, await fetchHistory(client,uid));
        await client.query("COMMIT");
        return {ok:true,state:publicState(u,now),result,message:"Already processed."};
      }
    }
    let amount=0, result={}, message="OK";
    const upd=async(sql,params)=>{ await client.query(sql,params); };
    const reload=async()=>{ u=(await client.query("SELECT * FROM ledger_users WHERE telegram_id=$1",[uid])).rows[0]; };

    if (action==="state") {
      /* History is attached below from the server ledger, identical
         for mini app and web. */
    }
    else if (action==="transfer_preview") {
      /* Read-only recipient lookup for the Send confirmation dialog.
         Reveals only the public @username + Agent ID of a member.
         If the client passes an amount, the 10M send minimum is
         enforced here too, so the preview never blesses a below-minimum
         amount that the transfer itself would reject. */
      const amtRaw=Number(body.amount);
      if (body.amount!==undefined && body.amount!==null && body.amount!=="") {
        if (!Number.isSafeInteger(amtRaw)||amtRaw<1)
          throw httpErr(400,"bad_amount","Enter a whole YAGENT amount to send.");
        if (amtRaw<MIN_SEND)
          throw httpErr(409,"below_minimum",`Minimum send is ${MIN_SEND.toLocaleString("en-US")} YAGENT.`);
      }
      const toRaw=String(body.username||"").trim().replace(/^@/,"");
      const to=toRaw?(await client.query(
        `SELECT telegram_id, username, agent_no FROM ledger_users
         WHERE lower(username)=lower($1) LIMIT 1`,[toRaw])).rows[0]:null;
      if (!to) throw httpErr(404,"recipient_not_found",
        "Recipient not found. Check the @username — the member must have chosen a username in Agent ID first.");
      result={found:true,username:to.username,agent_id:agentIdOf(to),
        is_self:Number(to.telegram_id)===uid,minimum:MIN_SEND};
      message=`@${to.username} found.`;
    }
    else if (action==="username_check") {
      /* Authenticated availability check; reveals nothing about other users.
         A username is chosen once, before the Agent ID card is issued, and
         is permanent — a user who already has one is told so here too. */
      if (u.username) {
        result={available:false,code:"username_locked",username:u.username};
        message=`Your username is @${u.username} — it is permanent and cannot be changed.`;
      } else {
        const v=checkUsernameFormat(body.username);
        if (!v.name) { result={available:false,code:v.code}; message=v.message; }
        else {
          const owner=(await client.query(
            "SELECT telegram_id FROM ledger_users WHERE lower(username)=lower($1) LIMIT 1",
            [v.name])).rows[0];
          if (!owner) { result={available:true,username:v.name};
            message=`@${v.name} is available.`; }
          else { result={available:false,code:"username_taken"};
            message="That username is already taken. Pick another one."; }
        }
      }
    } else if (action==="set_username") {
      /* Permanent, enforced here and not just hidden in the client: the
         row is locked FOR UPDATE, an existing name is refused outright,
         and the UPDATE itself only touches a still-empty username. */
      if (u.username)
        throw httpErr(409,"username_locked",
          `Your username is @${u.username}. Your username is permanent and cannot be changed.`);
      const v=checkUsernameFormat(body.username);
      if (!v.name) throw httpErr(400,v.code,v.message);
      /* Only the caller's own row, and the unique index decides races: a
         concurrent claim of the same name lands here as 23505, not a dupe. */
      let r;
      try {
        r=await client.query(
          "UPDATE ledger_users SET username=$2 WHERE telegram_id=$1 AND username IS NULL",
          [uid,v.name]);
      } catch (e) {
        if (e && e.code==="23505")
          throw httpErr(409,"username_taken","That username is already taken. Pick another one.");
        throw e;
      }
      if (!r.rowCount)
        throw httpErr(409,"username_locked","Your username is permanent and cannot be changed.");
      await reload();
      result={username:u.username||v.name,created:true};
      message=`🎉 Congratulations! Your Agent ID card is ready, @${result.username}.`;
    } else if (action==="set_withdraw_wallet") {
      /* Save the one GRAM address withdrawals may go to. First save and
         re-saving the same account (UQ/EQ forms included) never lock.
         Changing to a different account locks withdrawals for 24 hours
         and cancels + refunds every still-pending reservation, so no
         earlier withdraw can still pay the old address. */
      const wallet=String(body.wallet||"").trim();
      const newRaw=walletRaw(wallet);
      if (!newRaw)
        throw httpErr(400,"bad_wallet","Enter a valid UQ/EQ GRAM address.");
      const saved=String(u.withdraw_wallet||"");
      const savedRaw=saved?walletRaw(saved):null;
      let lockedUntil=Number(u.withdraw_locked_until||0);
      let changed=false, cancelled=0, refunded=0;
      if (!savedRaw) {
        /* First save (or a stored value that no longer validates, which
           withdraw_reserve treats as not set): no lock. */
        lockedUntil=0;
        await upd("UPDATE ledger_users SET withdraw_wallet=$2, withdraw_locked_until=$3 WHERE telegram_id=$1",
          [uid,wallet,lockedUntil]);
        message="✅ GRAM address saved. Withdrawals can only go to this address.";
      } else if (newRaw===savedRaw) {
        /* Same account, possibly the other UQ/EQ form: refresh the stored
           form only. An existing lock from an earlier change stays. */
        await upd("UPDATE ledger_users SET withdraw_wallet=$2 WHERE telegram_id=$1",
          [uid,wallet]);
        message="That GRAM address is already saved. No withdraw lock was added.";
      } else {
        changed=true;
        lockedUntil=now+WITHDRAW_WALLET_LOCK_SECONDS;
        const pending=(await client.query(
          `SELECT id,amount FROM withdraw_reservations
           WHERE telegram_id=$1 AND status='reserved' FOR UPDATE`,[uid])).rows;
        for (const r of pending) {
          await client.query("UPDATE withdraw_reservations SET status='refunded' WHERE id=$1",[r.id]);
          await client.query("UPDATE ledger_users SET balance=balance+$2 WHERE telegram_id=$1",
            [uid,Number(r.amount)]);
          await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
            VALUES($1,$2,'withdraw_refund',$3,'{}'::jsonb,$4) ON CONFLICT (idempotency_key) DO NOTHING`,
            ["reservation-refund-"+r.id, uid, Number(r.amount), now]);
          cancelled++; refunded+=Number(r.amount);
        }
        await upd("UPDATE ledger_users SET withdraw_wallet=$2, withdraw_locked_until=$3 WHERE telegram_id=$1",
          [uid,wallet,lockedUntil]);
        message="✅ GRAM address updated. Withdrawals are locked for 24 hours."+
          (refunded?` Pending withdraw refunded: ${refunded.toLocaleString("en-US")} YAGENT.`:"");
      }
      await reload();
      result={wallet:u.withdraw_wallet||wallet,
        locked_until:Number(u.withdraw_locked_until||0),
        changed,cancelled_reservations:cancelled,refunded};
    } else if (action==="card_upload") {
      /* Host the rendered Agent ID card PNG so it has a real https URL.
         The client canvas is the only source of the image; the server only
         checks that it really is a PNG of sane size. The code is issued
         once per user and kept on re-upload, so a shared/saved link keeps
         working after the card is re-rendered (tier change, new photo). */
      if (!u.username)
        throw httpErr(409,"no_username","Choose your username first to create your card.");
      const du=String(body.image||"");
      const m=/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(du);
      if (!m) throw httpErr(400,"bad_image","Upload a PNG image of your card.");
      const png=Buffer.from(m[1],"base64");
      if (png.length<10000 || png.length>CARD_MAX_PNG_BYTES)
        throw httpErr(400,"bad_image","That card image is not a valid size. Try again.");
      if (!(png[0]===0x89 && png[1]===0x50 && png[2]===0x4E && png[3]===0x47))
        throw httpErr(400,"bad_image","That file is not a PNG image.");
      const prev=(await client.query(
        "SELECT code FROM agent_cards WHERE telegram_id=$1",[uid])).rows[0];
      const code=prev?prev.code:crypto.randomBytes(9).toString("hex");
      await client.query(
        `INSERT INTO agent_cards(telegram_id,code,png,updated_at) VALUES($1,$2,$3,$4)
         ON CONFLICT (telegram_id) DO UPDATE SET png=EXCLUDED.png, updated_at=EXCLUDED.updated_at`,
        [uid,code,png,now]);
      result={code,url:"/api/card?code="+code};
      message="Card hosted.";
    } else if (action==="welcome") {
      if (u.welcome_claimed) throw httpErr(409,"already_claimed","Welcome bonus already claimed.");
      if (!(await checkChannel(uid))) throw httpErr(403,"join_channel","Join the channel first, then claim the bonus.");
      amount=WELCOME; result={amount};
      await upd("UPDATE ledger_users SET balance=balance+$2,welcome_claimed=TRUE WHERE telegram_id=$1",[uid,amount]);
      message=`🎉 Welcome bonus ${WELCOME.toLocaleString("en-US")} YAGENT added!`;
    } else if (action==="age") {
      if (u.age_claimed) throw httpErr(409,"already_claimed","Age reward already claimed.");
      amount=ageReward(ageYears(uid,now*1000)); result={amount};
      await upd("UPDATE ledger_users SET balance=balance+$2,age_claimed=TRUE WHERE telegram_id=$1",[uid,amount]);
      message=`🎉 Age reward ${amount.toLocaleString("en-US")} YAGENT added!`;
    } else if (action==="mining_collect") {
      amount=Math.floor(miningAccrued(u,now));
      if (amount<MIN_COLLECT) throw httpErr(409,"below_minimum",`Mining collect is available at ${MIN_COLLECT.toLocaleString("en-US")} YAGENT. You have mined ${amount.toLocaleString("en-US")} YAGENT so far — keep mining!`);
      await upd("UPDATE ledger_users SET balance=balance+$2,last_mining_collect=$3,mining_frozen_accrued=NULL WHERE telegram_id=$1",[uid,amount,now]);
      result={amount,minimum:MIN_COLLECT}; message=`⛏️ Mining collected: +${amount.toLocaleString("en-US")} YAGENT`;
    } else if (action==="tap") {
      const count=Number(body.count);
      if (!Number.isInteger(count)||count<1||count>1000) throw httpErr(400,"bad_tap_count","Invalid tap batch.");
      const day=todayWIB(now*1000);
      const earned=u.tap_day===day?Number(u.tap_earned||0):0;
      const lastTap=Number(u.tap_last_at||0);
      const elapsed=lastTap?Math.max(0,now-lastTap):0;
      const allowed=100+elapsed*20;
      amount=Math.min(count,Math.max(0,10000-earned),allowed);
      if (amount<1) throw httpErr(409,"tap_limit","Tap limit reached: 10,000 YAGENT");
      await upd("UPDATE ledger_users SET balance=balance+$2,tap_day=$3,tap_earned=$4,tap_last_at=$5 WHERE telegram_id=$1",
        [uid,amount,day,earned+amount,now]);
      result={amount,tap_earned:earned+amount}; message=`+${amount} YAGENT`;
    } else if (action==="spin") {
      const earned=1+Math.floor(Number(u.refcount||0)/2);
      if (Number(u.spins_used||0)>=earned) throw httpErr(409,"no_spins","Invite 2 friends to earn another spin!");
      const r=deps.random?deps.random():crypto.randomInt(0,1000000)/1000000;
      const [index,prize]=spinPrize(r); amount=prize; result={amount:prize,index};
      await upd("UPDATE ledger_users SET balance=balance+$2,spins_used=spins_used+1 WHERE telegram_id=$1",[uid,prize]);
      message=`🎡 You won ${prize.toLocaleString("en-US")} YAGENT!`;
    } else if (action==="stake") {
      const amt=Math.floor(Number(body.amount));
      if (!Number.isSafeInteger(amt)||amt<1) throw httpErr(400,"bad_amount","Enter a YAGENT amount to stake.");
      if (amt<MIN_STAKE) throw httpErr(400,"below_minimum",`Minimum stake is ${MIN_STAKE.toLocaleString("en-US")} YAGENT.`);
      const acc=Math.floor(stakeAccrued(u,now));
      if (amt>Number(u.balance)+acc) throw httpErr(409,"insufficient","Insufficient YAGENT balance.");
      amount=amt; result={amount:amt,accrued:acc};
      await upd(`UPDATE ledger_users SET balance=balance+$3-$2,staked=staked+$2,
        stake_started=CASE WHEN stake_started=0 THEN $4 ELSE stake_started END,
        last_stake_collect=$4,stake_frozen_accrued=NULL WHERE telegram_id=$1`,[uid,amt,acc,now]);
      message=`🔒 ${amt.toLocaleString("en-US")} YAGENT staked for 30 days.`;
    } else if (action==="stake_collect") {
      amount=Math.floor(stakeAccrued(u,now));
      if (amount<MIN_STAKE_COLLECT) throw httpErr(409,"below_minimum",`Staking profit collect is available at ${MIN_STAKE_COLLECT.toLocaleString("en-US")} YAGENT. You have earned ${amount.toLocaleString("en-US")} YAGENT so far — keep staking!`);
      await upd("UPDATE ledger_users SET balance=balance+$2,last_stake_collect=$3,stake_frozen_accrued=NULL WHERE telegram_id=$1",[uid,amount,now]);
      result={amount,minimum:MIN_STAKE_COLLECT}; message=`✅ Profit ${amount.toLocaleString("en-US")} YAGENT added.`;
    } else if (action==="unstake") {
      const st=Number(u.staked||0);
      if (!st || now < Number(u.stake_started||0)+30*86400) throw httpErr(409,"not_matured","No matured staking yet.");
      amount=st; result={amount:st};
      await upd("UPDATE ledger_users SET balance=balance+$2,staked=0,stake_started=0,last_stake_collect=0,stake_frozen_accrued=NULL WHERE telegram_id=$1",[uid,st]);
      message=`✅ ${st.toLocaleString("en-US")} YAGENT returned to your balance.`;
    } else if (action==="nft_draw") {
      if (u.nft_free_used) {
        await verifyPayment(body.txHash,1000000000,now);
        await client.query(`INSERT INTO payment_txs(tx_hash,telegram_id,purpose,amount_nano,created_at)
          VALUES($1,$2,'nft_draw',1000000000,$3)`,[String(body.txHash).toLowerCase(),uid,now]);
      }
      const r=(deps.random?deps.random():crypto.randomInt(0,1000000)/1000000)*100;
      const tier=nftTier(r);
      const counts={...(u.nft_counts||{})}; counts[tier.key]=Number(counts[tier.key]||0)+1;
      await upd("UPDATE ledger_users SET nft_counts=$2::jsonb,nft_free_used=TRUE WHERE telegram_id=$1",
        [uid,JSON.stringify(counts)]);
      result={tier:tier.key,name:tier.name,prize:tier.prize};
      message=`🎴 ${tier.name} NFT drawn. Burn it for ${tier.prize.toLocaleString("en-US")} YAGENT.`;
    } else if (action==="nft_burn") {
      const tier=NFT_TIERS.find(t=>t.key===body.tier);
      if (!tier) throw httpErr(400,"bad_tier","Unknown NFT tier.");
      const counts={...(u.nft_counts||{})};
      if (Number(counts[tier.key]||0)<1) throw httpErr(409,"not_owned","You do not own this NFT.");
      counts[tier.key]=Number(counts[tier.key])-1; amount=tier.prize;
      await upd("UPDATE ledger_users SET balance=balance+$2,nft_counts=$3::jsonb WHERE telegram_id=$1",
        [uid,amount,JSON.stringify(counts)]);
      result={amount,tier:tier.key,name:tier.name};
      message=`🔥 ${tier.name} NFT burned: +${amount.toLocaleString("en-US")} YAGENT`;
    } else if (action==="hash_buy") {
      const pack=PACKS[Number(body.pack)];
      if (!pack) throw httpErr(400,"bad_pack","Unknown hash pack.");
      const nano=Math.round(pack.price*1e9);
      await verifyPayment(body.txHash,nano,now);
      await client.query(`INSERT INTO payment_txs(tx_hash,telegram_id,purpose,amount_nano,created_at)
        VALUES($1,$2,'hash_buy',$3,$4)`,[String(body.txHash).toLowerCase(),uid,nano,now]);
      const hp=Number(body.pack)+pack.bonus;
      const packs=[...activePacks(u,now),{hp,earn:pack.earn,exp:now+pack.days*86400,pack:Number(body.pack)}];
      await upd("UPDATE ledger_users SET packs=$2::jsonb WHERE telegram_id=$1",[uid,JSON.stringify(packs)]);
      result={hp,earn:pack.earn,days:pack.days,bonus:pack.bonus,price:pack.price};
      message=`⚡ Hash power added: +${hp} GH/s for ${pack.days} days.`;
    } else if (action==="withdraw_reserve") {
      /* Withdrawals only ever go to the saved GRAM address, enforced here
         and not just by the locked UI field: no saved address, an active
         24h change-lock, or a client-supplied different address all
         refuse before any balance moves. */
      const saved=String(u.withdraw_wallet||"");
      const savedRaw=saved?walletRaw(saved):null;
      if (!savedRaw)
        throw httpErr(409,"withdraw_wallet_not_set",
          "Save your GRAM address in Profile first. Withdrawals can only go to that saved address.");
      const lockedUntil=Number(u.withdraw_locked_until||0);
      if (now<lockedUntil)
        throw httpErr(409,"withdraw_locked",
          `Withdrawals are locked until ${new Date(lockedUntil*1000).toISOString().replace("T"," ").slice(0,16)} UTC because your saved GRAM address was changed.`);
      const clientWallet=String(body.wallet||"").trim();
      if (clientWallet && walletRaw(clientWallet)!==savedRaw)
        throw httpErr(403,"wallet_mismatch",
          "Withdrawals can only go to your saved GRAM address. Change it in Profile first (withdrawals then lock for 24 hours).");
      const wallet=saved;
      const amt=Math.floor(Number(body.amount));
      if (!Number.isSafeInteger(amt)||amt<MIN_WITHDRAW)
        throw httpErr(400,"below_minimum",`Minimum withdraw is ${MIN_WITHDRAW.toLocaleString("en-US")} YAGENT.`);
      if (amt>Number(u.balance))
        throw httpErr(409,"insufficient","Insufficient Verified Balance.");
      const rid=crypto.randomBytes(16).toString("hex");
      const expires=now+RESERVATION_TTL;
      amount=-amt;
      result={reservation:rid,wallet,amount:amt,expires,balance_after:Number(u.balance)-amt};
      await upd("UPDATE ledger_users SET balance=balance-$2 WHERE telegram_id=$1",[uid,amt]);
      await client.query(`INSERT INTO withdraw_reservations(id,telegram_id,wallet,amount,balance_after,status,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,'reserved',$6,$7)`,
        [rid,uid,wallet,amt,Number(u.balance)-amt,now,expires]);
      message="Withdraw reserved.";
    } else if (action==="migrate") {
      /* One-time import of the frozen bot-ledger state, signed by the bot's
         claim signer and bound to this Telegram user. */
      const tok=String(body.mig||"");
      const dot=tok.lastIndexOf(".");
      if (dot<1) throw httpErr(400,"bad_migration","Invalid migration token.");
      const p=verifySigner("yagent-migrate-v1", tok.slice(0,dot), tok.slice(dot+1));
      if (p.uid!==uid || Number(p.exp||0)<now)
        throw httpErr(403,"bad_migration","Migration token does not match this user.");
      const done=(await client.query(
        "SELECT id FROM ledger_entries WHERE idempotency_key=$1",["migration-"+uid])).rows[0];
      if (done) { result={migrated:false,already:true}; message="Already migrated."; }
      else {
        let bal=clampInt(p.bal,0,1000000000000);
        const st=clampInt(p.st,0,1000000000000);
        /* Avoid double welcome/age if already claimed on Neon first. */
        if (p.claimed && u.welcome_claimed) bal=Math.max(0,bal-WELCOME);
        if (p.age_claimed && u.age_claimed) bal=Math.max(0,bal-ageReward(ageYears(uid,now*1000)));
        const counts={...(u.nft_counts||{})};
        for (const t of NFT_TIERS)
          counts[t.key]=Number(counts[t.key]||0)+clampInt((p.nft_counts||{})[t.key],0,10000);
        const packs=[...activePacks(u,now),
          ...(Array.isArray(p.packs)?p.packs.slice(0,20):[])
            .filter(x=>x&&Number(x.exp)>now)
            .map(x=>({hp:clampInt(x.hp,0,100000),earn:clampInt(x.earn,0,100000000),
                      exp:clampInt(x.exp,0,now+40*86400),pack:clampInt(x.pack,0,1000)}))];
        amount=bal; result={migrated:true,balance:bal,staked:st};
        /* Imported staking clock older than 24h: freeze the full profit
           accrued by now (same fair transition as deploy), paused until
           claimed, instead of capping it away. */
        const migStakeStart=Number(u.last_stake_collect)||clampInt(p.last_collect,0,now)||clampInt(p.stake_ts,0,now);
        const migStaked=Number(u.staked||0)+st;
        const migStakeFrozen=(migStaked>0 && migStakeStart>0 && now-migStakeStart>ACCRUAL_CAP_SECONDS)
          ? Math.floor(migStaked*levelOf(migStaked)[1]*(now-migStakeStart)/86400) : null;
        await upd(`UPDATE ledger_users SET balance=balance+$2, staked=staked+$3,
          usdt=usdt+$4, welcome_claimed=welcome_claimed OR $5, age_claimed=age_claimed OR $6,
          spins_used=GREATEST(spins_used,$7), refcount=GREATEST(refcount,$8),
          ref_earned=GREATEST(ref_earned,$9), nft_counts=$10::jsonb,
          nft_free_used=nft_free_used OR $11, packs=$12::jsonb,
          stake_started=CASE WHEN stake_started=0 THEN $13 ELSE stake_started END,
          last_stake_collect=CASE WHEN last_stake_collect=0 THEN $14 ELSE last_stake_collect END,
          last_mining_collect=GREATEST(last_mining_collect,$15),
          stake_frozen_accrued=COALESCE(stake_frozen_accrued,$16)
          WHERE telegram_id=$1`,
          [uid,bal,st,clampInt(p.usdt,0,1000000000),!!p.claimed,!!p.age_claimed,
           clampInt(p.spins_used,0,100000),clampInt(p.refcount,0,1000000),
           clampInt(p.ref_earned,0,1000000000000),JSON.stringify(counts),
           !!p.nft_free_used,JSON.stringify(packs),
           clampInt(p.stake_ts,0,now),clampInt(p.last_collect,0,now),
           clampInt(p.mine_last,0,now),migStakeFrozen]);
        /* Marker entry makes the import once-only even across idem keys. */
        await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
          VALUES($1,$2,'migration',$3,$4::jsonb,$5)`,
          ["migration-"+uid,uid,bal,JSON.stringify(result),now]);
        message="Balance migrated.";
      }
    } else if (action==="swap") {
      const amt=Math.floor(Number(body.amount));
      if (!Number.isSafeInteger(amt)||amt<1) throw httpErr(400,"bad_amount","Enter a YAGENT amount to swap.");
      if (amt>Number(u.balance)) throw httpErr(409,"insufficient","Insufficient YAGENT balance.");
      amount=-amt; result={amount:amt,usdt:amt/400000};
      await upd("UPDATE ledger_users SET balance=balance-$2,usdt=usdt+$3 WHERE telegram_id=$1",[uid,amt,amt/400000]);
      message=`⇄ Swapped ${amt.toLocaleString("en-US")} YAGENT to USDT.`;
    } else if (action==="transfer") {
      /* Member-to-member send by @username. Minimum send is
         MIN_SEND (10,000,000 YAGENT), enforced here and in
         transfer_preview. One balance pool: the ledger
         has a single server-side balance, and withdraw_reserve already
         treats that whole balance as withdrawable (min 10,000,000), so
         received YAGENT behaves exactly like any other earned balance —
         no new withdrawable class is created and no new balance is
         minted; this only moves existing balance between two users.
         Atomic: sender debit + recipient credit + both ledger entries
         happen in this request's transaction, or none of them do. */
      const toRaw=String(body.username||"").trim().replace(/^@/,"");
      const amtRaw=Number(body.amount);
      if (!Number.isSafeInteger(amtRaw)||amtRaw<1)
        throw httpErr(400,"bad_amount","Enter a whole YAGENT amount to send.");
      const amt=amtRaw;
      if (amt<MIN_SEND)
        throw httpErr(400,"below_minimum",`Minimum send is ${MIN_SEND.toLocaleString("en-US")} YAGENT.`);
      if (!toRaw)
        throw httpErr(400,"recipient_not_found",
          "Recipient not found. Check the @username — the member must have chosen a username in Agent ID first.");
      const to=(await client.query(
        `SELECT telegram_id, username, agent_no FROM ledger_users
         WHERE lower(username)=lower($1) LIMIT 1 FOR UPDATE`,[toRaw])).rows[0];
      if (!to)
        throw httpErr(404,"recipient_not_found",
          "Recipient not found. Check the @username — the member must have chosen a username in Agent ID first.");
      const toUid=Number(to.telegram_id);
      if (toUid===uid)
        throw httpErr(409,"cannot_send_self","You cannot send YAGENT to yourself.");
      if (amt>Number(u.balance))
        throw httpErr(409,"insufficient","Insufficient YAGENT balance.");
      const fromDisplay=u.username ? "@"+u.username
        : (user.username ? "@"+user.username : (user.first_name||"A YAGENT member"));
      const toAgentId=agentIdOf(to);
      amount=-amt;
      result={amount:amt,to_username:to.username,to_agent_id:toAgentId,
        balance_after:Number(u.balance)-amt};
      await upd("UPDATE ledger_users SET balance=balance-$2 WHERE telegram_id=$1",[uid,amt]);
      await upd("UPDATE ledger_users SET balance=balance+$2 WHERE telegram_id=$1",[toUid,amt]);
      /* Recipient-side entry: the generic insert below records the
         sender's side (type 'transfer', negative amount). */
      await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
        VALUES($1,$2,$3,$4,$5::jsonb,$6)`,
        [idem+"-to",toUid,"transfer_in",amt,JSON.stringify({from_uid:uid,from_display:fromDisplay,
          from_agent_id:agentIdOf(u),to_username:to.username,key:idem}),now]);
      message=`✈️ Sent ${amt.toLocaleString("en-US")} YAGENT to @${to.username}.`;
    } else {
      throw httpErr(400,"unknown_action","Unknown action.");
    }

    if (!plain) {
      await client.query(`INSERT INTO ledger_entries(idempotency_key,telegram_id,type,amount,meta,created_at)
        VALUES($1,$2,$3,$4,$5::jsonb,$6)`,
        [idem,uid,action,amount,JSON.stringify(result),now]);
      await reload();
    }
    /* State loads and every mutating action return the synced history,
       so the client is correct immediately without a reload. Plain
       profile reads (username check etc.) skip it. */
    if (action==="state" || !plain)
      attachHistory(result, await fetchHistory(client,uid));
    await client.query("COMMIT");
    return {ok:true,state:publicState(u,now),result,message,
      ...(webSessionOut?{webSession:webSessionOut,webUser:user}:{})};
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

module.exports = async (req,res) => {
  res.setHeader("Cache-Control","no-store");
  if (req.method!=="POST") return res.status(405).json({ok:false,error:"method_not_allowed",message:"Use POST."});
  try {
    let body, raw;
    try { raw=req.body; }
    catch { return res.status(400).json({ok:false,error:"invalid_json",message:"Request body must be valid JSON."}); }
    if (typeof raw==="string"){
      try { body=JSON.parse(raw||"{}"); }
      catch { return res.status(400).json({ok:false,error:"invalid_json",message:"Request body must be valid JSON."}); }
    } else body=raw||{};
    if (!body || typeof body!=="object" || Array.isArray(body))
      return res.status(400).json({ok:false,error:"invalid_json",message:"Request body must be a JSON object."});
    const out=await handle(body);
    return res.status(200).json(out);
  } catch(e) {
    const status=e.status||500;
    return res.status(status).json({ok:false,error:e.code||"ledger_error",
      message:status>=500&&!e.code?"Server ledger error. Try again later.":e.message});
  }
};
module.exports._test={validateInitData,validateTelegramLogin,issueWebSession,validateWebSession,spinPrize,nftTier,ageYears,ageReward,miningAccrued,stakeAccrued,publicState,handle,verifyPayment,verifySigner,validWallet,walletRaw,agentIdOf,checkUsernameFormat,MIN_STAKE,MIN_COLLECT,MIN_STAKE_COLLECT,ACCRUAL_CAP_SECONDS,MIN_WITHDRAW,MIN_SEND,CARD_MAX_PNG_BYTES,WITHDRAW_WALLET_LOCK_SECONDS,HISTORY_TYPES,fetchHistory,
  setDeps(d){deps=d||{};},config};
