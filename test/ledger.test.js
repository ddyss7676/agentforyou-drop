"use strict";
const test=require("node:test"), assert=require("node:assert"), crypto=require("crypto");
process.env.BOT_TOKEN="test-token";
process.env.DATABASE_URL="postgres://example.invalid/db";
const ledger=require("../api/ledger.js");
const T=ledger._test;
const NOW=1800000000;
function initData(uid=123,auth=NOW){
  const p=new URLSearchParams({auth_date:String(auth),query_id:"q1",
    user:JSON.stringify({id:uid,first_name:"Test"})});
  const check=[...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join("\n");
  const secret=crypto.createHmac("sha256","WebAppData").update("test-token").digest();
  p.set("hash",crypto.createHmac("sha256",secret).update(check).digest("hex"));
  return p.toString();
}
class FakeClient{
  constructor(db){this.db=db;}
  release(){}
  async query(sql,params=[]){
    const d=this.db;
    if(/CREATE TABLE|BEGIN|COMMIT|ROLLBACK/.test(sql)) return {rows:[],rowCount:0};
    if(sql.includes("INSERT INTO ledger_users")){
      if(!d.user) d.user={telegram_id:params[0],balance:0,staked:0,usdt:0,created_at:params[1],
        last_mining_collect:params[1],tap_day:"",tap_earned:0,tap_last_at:0,spins_used:0,
        refcount:0,ref_earned:0,welcome_claimed:false,age_claimed:false,stake_started:0,
        last_stake_collect:0,nft_counts:{},nft_free_used:false,packs:[]};
      return {rows:[],rowCount:1};
    }
    if(sql.includes("SELECT * FROM ledger_users")) return {rows:[{...d.user}]};
    if(sql.includes("SELECT type,amount,meta FROM ledger_entries")){
      const e=d.entries.get(params[0]); return {rows:e?[e]:[]};
    }
    if(sql.includes("INSERT INTO payment_txs")){
      if(d.payments.has(params[0])) throw new Error("unique violation");
      d.payments.add(params[0]); return {rows:[],rowCount:1};
    }
    if(sql.includes("INSERT INTO ledger_entries")){
      d.entries.set(params[0],{type:params[2],amount:params[3],meta:JSON.parse(params[4])});
      return {rows:[],rowCount:1};
    }
    if(sql.includes("UPDATE ledger_users")){
      const u=d.user;
      if(sql.includes("welcome_claimed=TRUE")){u.balance+=params[1];u.welcome_claimed=true;}
      else if(sql.includes("age_claimed=TRUE")){u.balance+=params[1];u.age_claimed=true;}
      else if(sql.includes("last_mining_collect=$3")){u.balance+=params[1];u.last_mining_collect=params[2];}
      else if(sql.includes("tap_day=$3")){u.balance+=params[1];u.tap_day=params[2];u.tap_earned=params[3];u.tap_last_at=params[4];}
      else if(sql.includes("spins_used=spins_used+1")){u.balance+=params[1];u.spins_used++;}
      else if(sql.includes("nft_free_used=TRUE")){u.nft_counts=JSON.parse(params[1]);u.nft_free_used=true;}
      else if(sql.includes("nft_counts=$3")){u.balance+=params[1];u.nft_counts=JSON.parse(params[2]);}
      else if(sql.includes("packs=$2")){u.packs=JSON.parse(params[1]);}
      else if(sql.includes("usdt=usdt+$3")){u.balance-=params[1];u.usdt+=params[2];}
      else if(sql.includes("last_stake_collect=$3")){u.balance+=params[1];u.last_stake_collect=params[2];}
      else if(sql.includes("staked=0")){u.balance+=params[1];u.staked=0;u.stake_started=0;u.last_stake_collect=0;}
      else if(sql.includes("staked=staked+$2")){u.balance+=params[2]-params[1];u.staked+=params[1];if(!u.stake_started)u.stake_started=params[3];u.last_stake_collect=params[3];}
      return {rows:[],rowCount:1};
    }
    throw new Error("unhandled SQL: "+sql);
  }
}
function setup(opts={}){
  const db={user:null,entries:new Map(),payments:new Set()};
  T.setDeps({pool:{connect:async()=>new FakeClient(db)},
    telegramCall:async()=>({ok:true,result:{status:opts.member===false?"left":"member"}}),
    random:()=>opts.random??0, nowMs:()=>NOW*1000,
    tonapiEvents:async()=>opts.events||{events:[]}});
  return db;
}
const call=(action,extra={},key="key-"+Math.random().toString(16).slice(2))=>T.handle({initData:initData(),action,idempotencyKey:key,...extra});

test("initData validation",()=>{
  assert.equal(T.validateInitData(initData(42),"test-token",NOW).id,42);
  assert.throws(()=>T.validateInitData(initData(42),"wrong",NOW),/Invalid Telegram/);
  assert.throws(()=>T.validateInitData(initData(42,NOW-90000),"test-token",NOW),/expired/);
});
test("fail closed missing env",async()=>{
  const oldDb=process.env.DATABASE_URL, oldTok=process.env.BOT_TOKEN;
  delete process.env.DATABASE_URL; delete process.env.POSTGRES_URL; delete process.env.BOT_TOKEN;
  await assert.rejects(()=>T.handle({initData:"x",action:"state"}),/not configured/);
  process.env.DATABASE_URL=oldDb; process.env.BOT_TOKEN=oldTok;
});
test("welcome once + idempotency + channel gate",async()=>{
  let db=setup({member:false});
  await assert.rejects(()=>call("welcome"),/Join the channel/);
  db=setup();
  const a=await call("welcome",{},"welcome-key-1");
  assert.equal(a.state.bal,2000000);
  const b=await call("welcome",{},"welcome-key-1");
  assert.equal(b.state.bal,2000000);
  await assert.rejects(()=>call("welcome",{},"welcome-key-2"),/already claimed/);
});
test("age once",async()=>{
  setup();
  const a=await call("age");
  assert.ok(a.result.amount>=100000);
  await assert.rejects(()=>call("age"),/already claimed/);
});
test("mining proration and tap cap",async()=>{
  const db=setup(); await call("state");
  db.user.last_mining_collect=NOW-43200;
  const m=await call("mining_collect");
  assert.equal(m.result.amount,25000);
  const t=await call("tap",{count:1000});
  assert.equal(t.result.amount,100); // burst sanity allowance
  assert.equal(T.miningAccrued({created_at:NOW-86400,last_mining_collect:NOW-86400,packs:[]},NOW),50000);
});
test("spin eligibility and RNG bounds",async()=>{
  setup({random:0.999});
  const s=await call("spin");
  assert.equal(s.result.amount,10000000); assert.equal(s.result.index,4);
  await assert.rejects(()=>call("spin"),/Invite 2 friends/);
  assert.deepEqual(T.spinPrize(0),[0,50000]);
  assert.deepEqual(T.spinPrize(0.85),[2,2000000]);
});
test("staking math and stake/collect",async()=>{
  const db=setup(); await call("state"); db.user.balance=10000000;
  await call("stake",{amount:5000000});
  assert.equal(db.user.staked,5000000);
  db.user.last_stake_collect=NOW-86400;
  assert.equal(Math.floor(T.stakeAccrued(db.user,NOW)),5000); // Silver 0.10%/day
  const c=await call("stake_collect");
  assert.equal(c.result.amount,5000);
});
test("payment verification rejection and NFT free draw/burn",async()=>{
  setup({random:0});
  await assert.rejects(()=>T.verifyPayment("a".repeat(64),1000000000,NOW),/not found/);
  const d=await call("nft_draw");
  assert.equal(d.result.tier,"common");
  const b=await call("nft_burn",{tier:"common"});
  assert.equal(b.result.amount,2000000);
});
