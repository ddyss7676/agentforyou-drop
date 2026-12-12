"use strict";
/* Per-user history indexes (load test 2026-12-12): ensureSchema must issue
   idempotent CREATE INDEX IF NOT EXISTS DDL for ledger_entries and
   withdraw_reservations so fetchHistory never seq-scans as tables grow. */
const test=require("node:test"), assert=require("node:assert"), crypto=require("crypto");
const fs=require("node:fs"), path=require("node:path");
process.env.BOT_TOKEN="test-token";
process.env.DATABASE_URL="postgres://test";
const ledger=require("../api/ledger.js");
const T=ledger._test;
const NOW=1800000000;
function initData(uid=123){
  const p=new URLSearchParams({auth_date:String(NOW),query_id:"q1",
    user:JSON.stringify({id:uid,first_name:"Test"})});
  const check=[...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join("\n");
  const secret=crypto.createHmac("sha256","WebAppData").update("test-token").digest();
  p.set("hash",crypto.createHmac("sha256",secret).update(check).digest("hex"));
  return p.toString();
}
const USER={telegram_id:123,balance:0,staked:0,usdt:0,created_at:NOW,
  last_mining_collect:NOW,tap_day:"",tap_earned:0,tap_last_at:0,spins_used:0,
  refcount:0,ref_earned:0,welcome_claimed:false,age_claimed:false,stake_started:0,
  last_stake_collect:0,nft_counts:{},nft_free_used:false,packs:[],username:"idx",
  agent_no:7,withdraw_wallet:"",withdraw_locked_until:0,
  mining_frozen_accrued:null,stake_frozen_accrued:null,accrual_cap_migrated:true};

test("ensureSchema issues per-user history index DDL on state load",async()=>{
  const sqls=[];
  const client={release(){},async query(sql){
    sqls.push(sql);
    if(sql.includes("SELECT * FROM ledger_users")) return {rows:[{...USER}]};
    return {rows:[],rowCount:0};
  }};
  T.setDeps({pool:{connect:async()=>client},nowMs:()=>NOW*1000});
  const out=await T.handle({initData:initData(),action:"state"});
  assert.equal(out.ok,true);
  const ddl=sqls.filter(s=>/CREATE INDEX/.test(s));
  assert.ok(ddl.some(s=>/CREATE INDEX IF NOT EXISTS ledger_entries_user_type_id_idx\s+ON ledger_entries\(telegram_id, type, id DESC\)/.test(s)),
    "ledger_entries index DDL: "+ddl.join(" | "));
  assert.ok(ddl.some(s=>/CREATE INDEX IF NOT EXISTS withdraw_reservations_user_created_idx\s+ON withdraw_reservations\(telegram_id, created_at DESC, id DESC\)/.test(s)),
    "withdraw_reservations index DDL: "+ddl.join(" | "));
  /* Plain CREATE INDEX only: CONCURRENTLY cannot run inside a transaction
     and ensureSchema must stay transaction-safe + idempotent. */
  assert.ok(!ddl.some(s=>/CONCURRENTLY/.test(s)),"no CONCURRENTLY");
  /* Indexes are created after their tables exist. */
  const joined=sqls.join("\n");
  assert.ok(joined.indexOf("CREATE TABLE IF NOT EXISTS ledger_entries")<
    joined.indexOf("ledger_entries_user_type_id_idx"));
  assert.ok(joined.indexOf("CREATE TABLE IF NOT EXISTS withdraw_reservations")<
    joined.indexOf("withdraw_reservations_user_created_idx"));
});

test("index DDL lives in ensureSchema, not in request paths",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../api/ledger.js"),"utf8");
  const schema=src.slice(src.indexOf("async function ensureSchema"),
    src.indexOf("function validateInitData"));
  assert.match(schema,/ledger_entries_user_type_id_idx/);
  assert.match(schema,/withdraw_reservations_user_created_idx/);
  assert.equal((src.match(/CREATE INDEX IF NOT EXISTS ledger_entries_user_type_id_idx/g)||[]).length,1);
  assert.equal((src.match(/CREATE INDEX IF NOT EXISTS withdraw_reservations_user_created_idx/g)||[]).length,1);
});
