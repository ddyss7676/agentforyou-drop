"use strict";
/* Agent ID numbering: unique, persistent, server-issued; pre-existing
   users backfilled in join order. The fake mirrors the Postgres pieces the
   code relies on (sequence, agent_no IS NULL guard, ORDER BY); the same
   SQL was also exercised against a real Postgres engine (PGlite). */
const test=require("node:test"), assert=require("node:assert"), crypto=require("crypto");
process.env.BOT_TOKEN="test-token";
process.env.DATABASE_URL="postgres://example.invalid/db";
const T=require("../api/ledger.js")._test;
const NOW=1800000000;
function initData(uid){
  const p=new URLSearchParams({auth_date:String(NOW),query_id:"q1",
    user:JSON.stringify({id:uid,first_name:"Test"})});
  const check=[...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join("\n");
  const secret=crypto.createHmac("sha256","WebAppData").update("test-token").digest();
  p.set("hash",crypto.createHmac("sha256",secret).update(check).digest("hex"));
  return p.toString();
}
function blankUser(uid,created){
  return {telegram_id:uid,balance:0,staked:0,usdt:0,created_at:created,
    last_mining_collect:created,tap_day:"",tap_earned:0,tap_last_at:0,spins_used:0,
    refcount:0,ref_earned:0,welcome_claimed:false,age_claimed:false,stake_started:0,
    last_stake_collect:0,nft_counts:{},nft_free_used:false,packs:[],agent_no:null,
    mining_frozen_accrued:null,stake_frozen_accrued:null,accrual_cap_migrated:false};
}
class FakeClient{
  constructor(db){this.db=db;}
  release(){}
  async query(sql,params=[]){
    const d=this.db;
    if(/CREATE TABLE|CREATE SEQUENCE|ALTER TABLE|CREATE (UNIQUE )?INDEX|BEGIN|COMMIT|ROLLBACK/.test(sql))
      return {rows:[],rowCount:0};
    if(sql.includes("SELECT telegram_id FROM ledger_users WHERE agent_no IS NULL"))
      return {rows:[...d.users.values()].filter(u=>!u.agent_no)
        .sort((a,b)=>a.created_at-b.created_at||a.telegram_id-b.telegram_id)
        .map(u=>({telegram_id:u.telegram_id}))};
    if(sql.includes("SELECT") && sql.includes("accrual_cap_migrated = FALSE"))
      return {rows:[...d.users.values()].filter(u=>!u.accrual_cap_migrated).map(u=>({...u}))};
    if(sql.includes("accrual_cap_migrated=TRUE")){
      const u=d.users.get(params[0]);
      if(!u || u.accrual_cap_migrated) return {rows:[],rowCount:0};
      u.mining_frozen_accrued=params[1]; u.stake_frozen_accrued=params[2];
      u.accrual_cap_migrated=true;
      return {rows:[],rowCount:1};
    }
    if(sql.includes("INSERT INTO ledger_users")){
      if(!d.users.has(params[0])){ const nu=blankUser(params[0],params[1]); nu.accrual_cap_migrated=true; d.users.set(params[0],nu); }
      return {rows:[],rowCount:1};
    }
    if(sql.includes("SELECT * FROM ledger_users"))
      return {rows:[{...d.users.get(params[0])}]};
    if(sql.includes("/*hist-")) return {rows:[]}; // synced history: empty in this suite
    if(sql.includes("FROM withdraw_reservations")) return {rows:[]};
    if(sql.includes("type='transfer_in'")) return {rows:[]}; // no transfers in this suite
    if(sql.includes("agent_no=nextval")){
      const u=d.users.get(params[0]);
      if(!u || u.agent_no) return {rows:[],rowCount:0}; // IS NULL guard
      u.agent_no=++d.seq;
      if([...d.users.values()].filter(x=>x.agent_no===u.agent_no).length>1)
        throw new Error("unique violation");
      return {rows:[{agent_no:u.agent_no}],rowCount:1};
    }
    throw new Error("unhandled SQL: "+sql);
  }
}
function setup(){
  const db={users:new Map(),seq:0};
  T.setDeps({pool:{connect:async()=>new FakeClient(db)},
    telegramCall:async()=>({ok:true,result:{status:"member"}}), nowMs:()=>NOW*1000});
  return db;
}
const state=uid=>T.handle({initData:initData(uid),action:"state"});

test("new users get unique sequential Agent numbers, persistent across reads",async()=>{
  setup();
  const a=await state(111), b=await state(222);
  assert.equal(a.state.agent_id,"YAGENT-000001");
  assert.equal(b.state.agent_id,"YAGENT-000002");
  assert.equal(a.state.joined_at,NOW);
  const again=await state(111);
  assert.equal(again.state.agent_id,"YAGENT-000001"); // never changes
  assert.equal(again.state.agent_no,1);
});
test("pre-existing users backfilled in join order, new user continues sequence",async()=>{
  const db=setup();
  // Ledger rows from before the agent_no column existed (inserted out of order).
  db.users.set(900,blankUser(900,NOW-100));
  db.users.set(700,blankUser(700,NOW-300));
  db.users.set(800,blankUser(800,NOW-300)); // tie on created_at -> telegram_id order
  const first=await state(900); // any request triggers the backfill first
  assert.equal(db.users.get(700).agent_no,1);
  assert.equal(db.users.get(800).agent_no,2);
  assert.equal(first.state.agent_id,"YAGENT-000003");
  assert.equal(first.state.joined_at,NOW-100); // honest original join time
  const fresh=await state(1234);
  assert.equal(fresh.state.agent_id,"YAGENT-000004");
  const nos=[...db.users.values()].map(u=>u.agent_no);
  assert.equal(new Set(nos).size,nos.length); // no collisions
});
test("agent id formatting",()=>{
  assert.equal(T.agentIdOf({agent_no:42}),"YAGENT-000042");
  assert.equal(T.agentIdOf({agent_no:1234567}),"YAGENT-1234567");
  assert.equal(T.agentIdOf({agent_no:null}),"");
  assert.equal(T.agentIdOf({}),"");
});
