"use strict";
const test=require("node:test"), assert=require("node:assert"), crypto=require("crypto");
const fs=require("node:fs"), path=require("node:path");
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
    if(/CREATE TABLE|CREATE SEQUENCE|ALTER TABLE|CREATE (UNIQUE )?INDEX|BEGIN|COMMIT|ROLLBACK/.test(sql)) return {rows:[],rowCount:0};
    if(sql.includes("SELECT telegram_id FROM ledger_users WHERE agent_no IS NULL"))
      return {rows:(d.user&&!d.user.agent_no)?[{telegram_id:d.user.telegram_id}]:[]};
    if(sql.includes("SELECT") && sql.includes("accrual_cap_migrated = FALSE"))
      return {rows:[...(d.users?d.users.values():[])]
        .filter(u=>!u.accrual_cap_migrated).map(u=>({...u}))};
    if(sql.includes("lower(username)=lower($1)")){
      const found=[...(d.users?d.users.values():[])]
        .find(x=>(x.username||"").toLowerCase()===String(params[0]).toLowerCase());
      return {rows:found?[{telegram_id:found.telegram_id,username:found.username,agent_no:found.agent_no||0}]:[]};
    }
    if(sql.includes("/*hist-main*/")){
      const types=params[1];
      const rows=[...d.entries.values()]
        .map((e,i)=>({...e,_i:i}))
        .filter(e=>e.telegram_id===params[0]&&types.includes(e.type)&&e.type!=="tap")
        .sort((a,b)=>b._i-a._i).slice(0,50)
        .map(e=>({id:e._i+1,idempotency_key:e.key,type:e.type,amount:e.amount,meta:e.meta,created_at:e.created_at}));
      return {rows};
    }
    if(sql.includes("/*hist-tap*/")){
      const rows=[...d.entries.values()]
        .map((e,i)=>({...e,_i:i}))
        .filter(e=>e.telegram_id===params[0]&&e.type==="tap")
        .sort((a,b)=>b._i-a._i).slice(0,1000)
        .map(e=>({id:e._i+1,amount:e.amount,created_at:e.created_at}));
      return {rows};
    }
    if(sql.includes("/*hist-withdraw*/")){
      const rows=[...d.reservations.values()]
        .filter(r=>r.telegram_id===params[0])
        .sort((a,b)=>b.created_at-a.created_at).slice(0,20)
        .map(r=>({id:r.id,amount:r.amount,wallet:r.wallet,status:r.status,
          created_at:r.created_at,expires_at:r.expires_at}));
      return {rows};
    }
    if(sql.includes("SELECT") && sql.includes("type='transfer_in'")){
      const rows=[...d.entries.values()].filter(e=>e.type==="transfer_in"&&e.telegram_id===params[0])
        .slice(-20).reverse().map(e=>({idempotency_key:e.key,amount:e.amount,meta:e.meta,created_at:e.created_at}));
      return {rows};
    }
    if(sql.includes("SELECT code FROM agent_cards")){
      const c=d.cards&&d.cards.get(params[0]);
      return {rows:c?[{code:c.code}]:[]};
    }
    if(sql.includes("INSERT INTO agent_cards")){
      if(!d.cards) d.cards=new Map();
      d.cards.set(params[0],{code:params[1],png:params[2]});
      return {rows:[],rowCount:1};
    }
    if(sql.includes("INSERT INTO ledger_users")){
      let u=d.users&&d.users.get(params[0]);
      if(!u){
        u={telegram_id:params[0],balance:0,staked:0,usdt:0,created_at:params[1],
          last_mining_collect:params[1],tap_day:"",tap_earned:0,tap_last_at:0,spins_used:0,
          refcount:0,ref_earned:0,welcome_claimed:false,age_claimed:false,stake_started:0,
          last_stake_collect:0,nft_counts:{},nft_free_used:false,packs:[],username:"",agent_no:0,
          withdraw_wallet:"",withdraw_locked_until:0,
          mining_frozen_accrued:null,stake_frozen_accrued:null,accrual_cap_migrated:true};
        if(d.users) d.users.set(params[0],u);
      }
      if(params[0]===123) d.user=u;
      return {rows:[],rowCount:1};
    }
    if(sql.includes("SELECT * FROM ledger_users")) return {rows:[{...((d.users&&d.users.get(params[0]))||d.user)}]};
    if(sql.includes("SELECT id FROM ledger_entries")){
      return {rows:d.entries.has(params[0])?[{id:1}]:[]};
    }
    if(sql.includes("SELECT type,amount,meta FROM ledger_entries")){
      const e=d.entries.get(params[0]); return {rows:e?[e]:[]};
    }
    if(sql.includes("FROM withdraw_reservations")){
      let rows=[...d.reservations.values()];
      if(sql.includes("expires_at<")) rows=rows.filter(r=>r.telegram_id===params[0]&&r.status==="reserved"&&r.expires_at<params[1]);
      else if(sql.includes("status='reserved'")) rows=rows.filter(r=>r.telegram_id===params[0]&&r.status==="reserved");
      else rows=rows.filter(r=>r.id===params[0]);
      return {rows:rows.map(r=>({...r}))};
    }
    if(sql.includes("INSERT INTO withdraw_reservations")){
      d.reservations.set(params[0],{id:params[0],telegram_id:params[1],wallet:params[2],
        amount:params[3],balance_after:params[4],status:"reserved",created_at:params[5],expires_at:params[6]});
      return {rows:[],rowCount:1};
    }
    if(sql.includes("UPDATE withdraw_reservations")){
      const r=d.reservations.get(params[0]);
      if(r) r.status=sql.includes("'consumed'")?"consumed":"refunded";
      return {rows:[],rowCount:r?1:0};
    }
    if(sql.includes("INSERT INTO payment_txs")){
      if(d.payments.has(params[0])) throw new Error("unique violation");
      d.payments.add(params[0]); return {rows:[],rowCount:1};
    }
    if(sql.includes("INSERT INTO ledger_entries")){
      if(d.entries.has(params[0])){
        if(sql.includes("ON CONFLICT")) return {rows:[],rowCount:0};
        throw new Error("unique violation");
      }
      const meta=params.length>5?JSON.parse(params[4]):{};
      d.entries.set(params[0],{type:params[2],amount:params[3],meta,
        telegram_id:params[1],key:params[0],created_at:params[5]});
      return {rows:sql.includes("RETURNING")?[{id:1}]:[],rowCount:1};
    }
    if(sql.includes("UPDATE ledger_users")){
      const u=(d.users&&d.users.get(params[0]))||d.user;
      if(sql.includes("accrual_cap_migrated=TRUE")){
        if(u.accrual_cap_migrated) return {rows:[],rowCount:0}; // once-only guard
        u.mining_frozen_accrued=params[1]; u.stake_frozen_accrued=params[2];
        u.accrual_cap_migrated=true;
        return {rows:[],rowCount:1};
      }
      if(sql.includes("agent_no=nextval")){
        if(!u.agent_no) u.agent_no=(d.seq=(d.seq||0)+1);
        return {rows:[{agent_no:u.agent_no}],rowCount:1};
      }
      if(sql.includes("SET username=$2")){ u.username=params[1]; }
      if(sql.includes("withdraw_wallet=$2")){
        u.withdraw_wallet=params[1];
        if(sql.includes("withdraw_locked_until=$3")) u.withdraw_locked_until=params[2];
      }
      if(sql.includes("welcome_claimed=TRUE")){u.balance+=params[1];u.welcome_claimed=true;}
      else if(sql.includes("age_claimed=TRUE")){u.balance+=params[1];u.age_claimed=true;}
      else if(sql.includes("last_mining_collect=$3")){u.balance+=params[1];u.last_mining_collect=params[2];u.mining_frozen_accrued=null;}
      else if(sql.includes("tap_day=$3")){u.balance+=params[1];u.tap_day=params[2];u.tap_earned=params[3];u.tap_last_at=params[4];}
      else if(sql.includes("spins_used=spins_used+1")){u.balance+=params[1];u.spins_used++;}
      else if(sql.includes("nft_free_used=TRUE")){u.nft_counts=JSON.parse(params[1]);u.nft_free_used=true;}
      else if(sql.includes("nft_counts=$3")){u.balance+=params[1];u.nft_counts=JSON.parse(params[2]);}
      else if(sql.includes("packs=$2")){u.packs=JSON.parse(params[1]);}
      else if(sql.includes("usdt=usdt+$3")){u.balance-=params[1];u.usdt+=params[2];}
      else if(sql.includes("last_stake_collect=$3")){u.balance+=params[1];u.last_stake_collect=params[2];u.stake_frozen_accrued=null;}
      else if(sql.includes("staked=0")){u.balance+=params[1];u.staked=0;u.stake_started=0;u.last_stake_collect=0;u.stake_frozen_accrued=null;}
      else if(sql.includes("staked=staked+$2")){u.balance+=params[2]-params[1];u.staked+=params[1];if(!u.stake_started)u.stake_started=params[3];u.last_stake_collect=params[3];u.stake_frozen_accrued=null;}
      else if(sql.includes("balance=balance+$2, staked=staked+$3")){
        u.balance+=params[1];u.staked+=params[2];u.usdt+=params[3];
        u.welcome_claimed=u.welcome_claimed||params[4];u.age_claimed=u.age_claimed||params[5];
        u.spins_used=Math.max(u.spins_used,params[6]);u.refcount=Math.max(u.refcount,params[7]);
        u.ref_earned=Math.max(u.ref_earned,params[8]);u.nft_counts=JSON.parse(params[9]);
        u.nft_free_used=u.nft_free_used||params[10];u.packs=JSON.parse(params[11]);
        if(!u.stake_started)u.stake_started=params[12];
        if(!u.last_stake_collect)u.last_stake_collect=params[13];
        u.last_mining_collect=Math.max(u.last_mining_collect,params[14]);
        if(u.stake_frozen_accrued==null)u.stake_frozen_accrued=params[15]??null;}
      else if(sql.includes("refcount=refcount+1")){u.balance+=params[1];u.refcount++;u.ref_earned+=params[1];}
      else if(sql.includes("balance=balance-$2")){u.balance-=params[1];}
      else if(sql.includes("balance=balance+$2")){u.balance+=params[1];}
      return {rows:[],rowCount:1};
    }
    throw new Error("unhandled SQL: "+sql);
  }
}
const signerKeys=crypto.generateKeyPairSync("ed25519");
const signerPubHex=signerKeys.publicKey.export({format:"der",type:"spki"}).subarray(-32).toString("hex");
function signPayload(domain,obj){
  const b64=Buffer.from(JSON.stringify(obj)).toString("base64url");
  const sig=crypto.sign(null,Buffer.from(domain+"."+b64),signerKeys.privateKey).toString("hex");
  return {payload:b64,sig};
}
function setup(opts={}){
  const db={user:null,users:new Map(),entries:new Map(),payments:new Set(),reservations:new Map(),cards:new Map()};
  T.setDeps({signerPubkeyHex:signerPubHex,pool:{connect:async()=>new FakeClient(db)},
    telegramCall:async()=>({ok:true,result:{status:opts.member===false?"left":"member"}}),
    random:()=>opts.random??0, nowMs:opts.nowMs||(()=>NOW*1000),
    tonapiEvents:async()=>opts.events||{events:[]}});
  return db;
}
const call=(action,extra={},key="key-"+Math.random().toString(16).slice(2))=>T.handle({initData:initData(),action,idempotencyKey:key,...extra});
const callAs=(uid,action,extra={},key="key-"+Math.random().toString(16).slice(2))=>T.handle({initData:initData(uid),action,idempotencyKey:key,...extra});
const callAt=(auth,action,extra={},key="key-"+Math.random().toString(16).slice(2))=>T.handle({initData:initData(123,auth),action,idempotencyKey:key,...extra});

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
  assert.equal(a.result.amount,500000,"welcome pays the new 500,000");
  assert.equal(a.state.bal,500000);
  assert.equal(a.state.welcome,500000);
  const b=await call("welcome",{},"welcome-key-1");
  assert.equal(b.state.bal,500000);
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
test("mining collect minimum 10,000",async()=>{
  const db=setup(); await call("state");
  db.user.last_mining_collect=NOW-17279; // floor = 9,999 YAGENT at 50,000/day
  assert.equal(Math.floor(T.miningAccrued(db.user,NOW)),9999);
  const balBefore=db.user.balance, clockBefore=db.user.last_mining_collect;
  await assert.rejects(()=>call("mining_collect"),/10,000/);
  assert.equal(db.user.balance,balBefore,"rejected collect changes no balance");
  assert.equal(db.user.last_mining_collect,clockBefore,"rejected collect keeps accrual clock");
  db.user.last_mining_collect=NOW-17280; // exactly 10,000 YAGENT
  const m=await call("mining_collect");
  assert.equal(m.result.amount,10000);
  // accrual below the minimum stays intact and can be claimed once it reaches the minimum
  db.user.last_mining_collect=NOW-86400;
  const m2=await call("mining_collect");
  assert.equal(m2.result.amount,50000);
});
test("staking math and stake/collect",async()=>{
  const db=setup(); await call("state"); db.user.balance=10000000;
  await call("stake",{amount:5000000});
  assert.equal(db.user.staked,5000000);
  db.user.last_stake_collect=NOW-86400;
  assert.equal(Math.floor(T.stakeAccrued(db.user,NOW)),5000); // Silver 0.10%/day
  // Staking collect minimum is now 100, so a 500k Bronze stake
  // (250/day under the 24h cap) can actually collect.
  assert.equal(T.MIN_STAKE_COLLECT,100);
  assert.equal(T.MIN_COLLECT,10000,"mining collect minimum unchanged");
  const c=await call("stake_collect");
  assert.equal(c.result.amount,5000);
  assert.equal(c.result.minimum,100);
  // Profit below 100 cannot be collected; accrual stays intact.
  db.user.last_stake_collect=NOW-1711; // floor = 99 YAGENT at 5,000/day
  assert.equal(Math.floor(T.stakeAccrued(db.user,NOW)),99);
  const balBefore=db.user.balance, clockBefore=db.user.last_stake_collect;
  await assert.rejects(()=>call("stake_collect"),/available at 100 YAGENT/);
  assert.equal(db.user.balance,balBefore,"rejected collect changes no balance");
  assert.equal(db.user.last_stake_collect,clockBefore,"rejected collect keeps accrual clock");
  assert.equal(db.user.staked,5000000,"rejected collect keeps stake");
  db.user.last_stake_collect=NOW-1728; // exactly 100 YAGENT profit
  const c2=await call("stake_collect");
  assert.equal(c2.result.amount,100);
});
test("24h cap: mining and staking pause at one day, claim resets timer",async()=>{
  let nowSec=NOW;
  const db=setup({nowMs:()=>nowSec*1000});
  await call("state"); db.user.balance=20000000;
  await call("stake",{amount:5000000}); // Silver: 5,000/day; mining free: 50,000/day
  // Pure formulas stop exactly at 24h, however long unclaimed.
  assert.equal(T.ACCRUAL_CAP_SECONDS,86400);
  assert.equal(T.miningAccrued({created_at:NOW-3*86400,last_mining_collect:NOW-3*86400,packs:[]},NOW),50000);
  assert.equal(T.miningAccrued({created_at:NOW-86400,last_mining_collect:NOW-86400,packs:[]},NOW),50000);
  assert.equal(T.miningAccrued({created_at:NOW-43200,last_mining_collect:NOW-43200,packs:[]},NOW),25000);
  assert.equal(T.stakeAccrued({staked:5000000,stake_started:NOW-3*86400,last_stake_collect:NOW-3*86400},NOW),5000);
  assert.equal(T.stakeAccrued({staked:5000000,stake_started:NOW-43200,last_stake_collect:NOW-43200},NOW),2500);
  // Frozen transition amounts are rate-proof.
  assert.equal(T.miningAccrued({created_at:NOW-9*86400,last_mining_collect:NOW-9*86400,
    packs:[{earn:75000000,exp:NOW+86400}],mining_frozen_accrued:150000},NOW),150000);
  assert.equal(T.stakeAccrued({staked:250000000,stake_started:NOW-9*86400,
    last_stake_collect:NOW-9*86400,stake_frozen_accrued:15000},NOW),15000);
  // 12h in: still growing; at 24h: paused at the one-day value.
  db.user.last_mining_collect=NOW-43200; db.user.last_stake_collect=NOW-43200;
  let st=await call("state");
  assert.equal(st.state.mine_accrued,25000); assert.equal(st.state.acc,2500);
  assert.equal(st.state.mine_paused,0); assert.equal(st.state.stake_paused,0);
  assert.equal(st.state.mine_cap_at,NOW+43200);
  assert.equal(st.state.stake_cap_at,NOW+43200);
  nowSec=NOW+43200; // exactly the 24h mark
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,50000); assert.equal(st.state.acc,5000);
  assert.equal(st.state.mine_paused,1); assert.equal(st.state.stake_paused,1);
  nowSec=NOW+3*86400; // two more days unclaimed: no growth at all
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,50000,"mining frozen at 24h value");
  assert.equal(st.state.acc,5000,"staking frozen at 24h value");
  // Claim after >24h pays the capped amount and restarts both timers.
  const balBefore=db.user.balance;
  const m=await callAt(nowSec,"mining_collect");
  assert.equal(m.result.amount,50000);
  const c=await callAt(nowSec,"stake_collect");
  assert.equal(c.result.amount,5000);
  assert.equal(db.user.balance,balBefore+55000);
  assert.equal(db.user.last_mining_collect,nowSec);
  assert.equal(db.user.last_stake_collect,nowSec);
  nowSec+=43200; // 12h after claiming: accruing again from zero
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,25000); assert.equal(st.state.acc,2500);
  assert.equal(st.state.mine_paused,0); assert.equal(st.state.stake_paused,0);
});
test("24h cap transition: pre-deploy >24h accrual preserved frozen until first claim",async()=>{
  let nowSec=NOW;
  const db=setup({nowMs:()=>nowSec*1000});
  // A ledger row from before the cap shipped: 3 days unclaimed, not yet
  // migrated. Mining 50,000/day -> 150,000; Silver stake 5,000/day -> 15,000.
  db.users.set(123,{telegram_id:123,balance:10000000,staked:5000000,usdt:0,
    created_at:NOW-30*86400,last_mining_collect:NOW-3*86400,tap_day:"",tap_earned:0,
    tap_last_at:0,spins_used:0,refcount:0,ref_earned:0,welcome_claimed:true,
    age_claimed:true,stake_started:NOW-30*86400,last_stake_collect:NOW-3*86400,
    nft_counts:{},nft_free_used:false,packs:[],username:"oldtimer",agent_no:3,
    withdraw_wallet:"",withdraw_locked_until:0,
    mining_frozen_accrued:null,stake_frozen_accrued:null,accrual_cap_migrated:false});
  let st=await call("state"); // first authenticated call runs the freeze
  assert.equal(db.user.accrual_cap_migrated,true);
  assert.equal(db.user.mining_frozen_accrued,150000,"full 3-day mining preserved");
  assert.equal(db.user.stake_frozen_accrued,15000,"full 3-day profit preserved");
  assert.equal(st.state.mine_accrued,150000); assert.equal(st.state.acc,15000);
  assert.equal(st.state.mine_frozen_accrued,150000);
  assert.equal(st.state.stake_frozen_accrued,15000);
  assert.equal(st.state.mine_paused,1); assert.equal(st.state.stake_paused,1);
  // Rate changes while paused must not move the frozen amounts: a huge
  // hash pack and a Platinum-sized stake change nothing claimable.
  db.user.packs=[{hp:1500,earn:75000000,exp:NOW+30*86400,pack:1000}];
  db.user.staked=250000000;
  nowSec=NOW+2*86400; // two more days pass: still frozen, no growth
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,150000,"frozen mining ignores pack + time");
  assert.equal(st.state.acc,15000,"frozen profit ignores tier + time");
  // First claims pay the frozen amounts in full and clear the freeze.
  const m=await callAt(nowSec,"mining_collect");
  assert.equal(m.result.amount,150000);
  assert.equal(db.user.mining_frozen_accrued,null);
  const c=await callAt(nowSec,"stake_collect");
  assert.equal(c.result.amount,15000);
  assert.equal(db.user.stake_frozen_accrued,null);
  // From here the plain 24h cap applies at the new rates.
  db.user.packs=[]; db.user.staked=5000000;
  nowSec+=2*86400;
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,50000,"post-claim mining caps at 24h");
  assert.equal(st.state.acc,5000,"post-claim staking caps at 24h");
  assert.equal(st.state.mine_frozen_accrued,null);
  assert.equal(st.state.stake_frozen_accrued,null);
});
test("24h cap transition: under-24h user keeps growing to the 24h mark",async()=>{
  let nowSec=NOW;
  const db=setup({nowMs:()=>nowSec*1000});
  db.users.set(123,{telegram_id:123,balance:0,staked:5000000,usdt:0,
    created_at:NOW-30*86400,last_mining_collect:NOW-43200,tap_day:"",tap_earned:0,
    tap_last_at:0,spins_used:0,refcount:0,ref_earned:0,welcome_claimed:true,
    age_claimed:true,stake_started:NOW-30*86400,last_stake_collect:NOW-43200,
    nft_counts:{},nft_free_used:false,packs:[],username:"halftime",agent_no:4,
    withdraw_wallet:"",withdraw_locked_until:0,
    mining_frozen_accrued:null,stake_frozen_accrued:null,accrual_cap_migrated:false});
  let st=await call("state");
  assert.equal(db.user.accrual_cap_migrated,true);
  assert.equal(db.user.mining_frozen_accrued,null,"no freeze under 24h");
  assert.equal(db.user.stake_frozen_accrued,null);
  assert.equal(st.state.mine_accrued,25000); assert.equal(st.state.acc,2500);
  nowSec=NOW+43200; // reaches 24h since last collect
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,50000); assert.equal(st.state.acc,5000);
  nowSec=NOW+5*86400; // long past: paused at the 24h value, never re-frozen
  st=await callAt(nowSec,"state");
  assert.equal(st.state.mine_accrued,50000);
  assert.equal(st.state.acc,5000);
  assert.equal(db.user.mining_frozen_accrued,null,"crossing 24h after deploy does not freeze");
});
test("stake top-up auto-collects capped and frozen profit, no minimum",async()=>{
  const db=setup(); await call("state"); db.user.balance=20000000;
  await call("stake",{amount:5000000});
  db.user.last_stake_collect=NOW-3*86400; // capped at one day: 5,000
  const balBefore=db.user.balance;
  const top=await call("stake",{amount:4000000});
  assert.equal(top.result.accrued,5000,"top-up pays capped profit");
  assert.equal(db.user.balance,balBefore+5000-4000000);
  assert.equal(db.user.staked,9000000);
  assert.equal(db.user.last_stake_collect,NOW,"timer restarts at top-up");
  // Frozen transition profit is paid in full by a top-up, with no
  // collect minimum on that path.
  db.user.stake_frozen_accrued=750;
  const bal2=db.user.balance;
  const top2=await call("stake",{amount:4000000});
  assert.equal(top2.result.accrued,750,"top-up pays frozen profit in full");
  assert.equal(db.user.balance,bal2+750-4000000);
  assert.equal(db.user.stake_frozen_accrued,null,"freeze cleared by top-up");
});
test("minimum stake is 500,000 YAGENT",async()=>{
  const db=setup(); await call("state"); db.user.balance=10000000;
  assert.equal(T.MIN_STAKE,500000);
  assert.equal(T.MIN_SEND,10000000);
  const balBefore=db.user.balance;
  await assert.rejects(()=>call("stake",{amount:499999}),/Minimum stake is 500,000/);
  assert.equal(db.user.balance,balBefore,"rejected stake changes no balance");
  assert.equal(db.user.staked,0,"rejected stake adds no stake");
  assert.equal(db.user.stake_started,0,"rejected stake starts no lock");
  const ok=await call("stake",{amount:500000});
  assert.equal(ok.result.amount,500000);
  assert.equal(db.user.staked,500000);
  // A top-up below the minimum is also rejected, even with an existing stake.
  await assert.rejects(()=>call("stake",{amount:499999}),/Minimum stake is 500,000/);
  assert.equal(db.user.staked,500000,"rejected top-up keeps existing stake");
  const top=await call("stake",{amount:500000});
  assert.equal(top.result.amount,500000);
  assert.equal(db.user.staked,1000000);
});
test("payment verification rejection and NFT free draw/burn",async()=>{
  setup({random:0});
  await assert.rejects(()=>T.verifyPayment("a".repeat(64),1000000000,NOW),/not found/);
  const d=await call("nft_draw");
  assert.equal(d.result.tier,"common");
  const b=await call("nft_burn",{tier:"common"});
  assert.equal(b.result.amount,2000000);
});

const WALLET="UQDJOCHOsRM8120NFxy-Ff3-XPZwimBkXLj6aZuGVthX7xOj";
test("withdraw reserve debits Neon, bot consume/refund signed",async()=>{
  const db=setup(); await call("state"); db.user.balance=30000000;
  assert.equal(T.validWallet(WALLET),true);
  assert.equal(T.validWallet("UQ"+"A".repeat(46)),false);
  const saved=await call("set_withdraw_wallet",{wallet:WALLET});
  assert.equal(saved.result.changed,false);
  assert.equal(saved.state.withdraw_wallet,WALLET);
  assert.equal(saved.state.withdraw_locked_until,0,"first save does not lock");
  await assert.rejects(()=>call("withdraw_reserve",{wallet:WALLET,amount:9999999}),/Minimum withdraw/);
  const r=await call("withdraw_reserve",{wallet:WALLET,amount:25000000},"reserve-key-1");
  assert.equal(r.state.bal,5000000);
  const rid=r.result.reservation;
  const again=await call("withdraw_reserve",{wallet:WALLET,amount:25000000},"reserve-key-1");
  assert.equal(again.result.reservation,rid); assert.equal(db.user.balance,5000000);
  // unsigned / wrong-signer consume rejected
  await assert.rejects(()=>T.handle({action:"bot_consume_reservation",payload:"e30",sig:"0".repeat(128)}),/Invalid signed/);
  const c=await T.handle({action:"bot_consume_reservation",
    ...signPayload("yagent-reservation-v1",{id:rid,uid:123,exp:NOW})});
  assert.equal(c.reservation.amount,25000000); assert.equal(c.reservation.wallet,WALLET);
  const c2=await T.handle({action:"bot_consume_reservation",
    ...signPayload("yagent-reservation-v1",{id:rid,uid:123,exp:NOW})});
  assert.equal(c2.reservation.already,true);
  const rf=await T.handle({action:"bot_refund_reservation",
    ...signPayload("yagent-reservation-v1",{id:rid,uid:123,exp:NOW})});
  assert.equal(rf.reservation.status,"refunded"); assert.equal(db.user.balance,30000000);
  await T.handle({action:"bot_refund_reservation",
    ...signPayload("yagent-reservation-v1",{id:rid,uid:123,exp:NOW})});
  assert.equal(db.user.balance,30000000); // refund once only
});
test("expired reservation auto-refunds on state",async()=>{
  const db=setup(); await call("state"); db.user.balance=50000000;
  await call("set_withdraw_wallet",{wallet:WALLET});
  const r=await call("withdraw_reserve",{wallet:WALLET,amount:10000000});
  db.reservations.get(r.result.reservation).expires_at=NOW-1;
  const st=await call("state");
  assert.equal(st.state.bal,50000000);
});
const WALLET_EQ="EQDJOCHOsRM8120NFxy-Ff3-XPZwimBkXLj6aZuGVthX705m"; // same account as WALLET
const WALLET2="UQC3w7H74maV3aDvxIhD3DVLuPM1FTtqNUb2zyeAUiZ5gsRp"; // different account
test("saved GRAM address: first save, same/EQ re-save, mismatch, change cancels pending",async()=>{
  const db=setup(); const st=await call("state"); db.user.balance=50000000;
  assert.equal(st.state.withdraw_wallet,"");
  assert.equal(st.state.withdraw_locked_until,0);
  assert.equal(T.walletRaw(WALLET),T.walletRaw(WALLET_EQ),"UQ/EQ forms are one account");
  assert.notEqual(T.walletRaw(WALLET),T.walletRaw(WALLET2));
  assert.equal(T.walletRaw("UQ"+"A".repeat(46)),null);
  // No saved address: withdraw refused, balance untouched.
  await assert.rejects(()=>call("withdraw_reserve",{wallet:WALLET,amount:10000000}),
    e=>e.code==="withdraw_wallet_not_set"&&/Profile/.test(e.message));
  assert.equal(db.user.balance,50000000);
  // Invalid address (bad CRC/tag): refused, nothing stored.
  await assert.rejects(()=>call("set_withdraw_wallet",{wallet:"UQ"+"A".repeat(46)}),
    e=>e.code==="bad_wallet");
  assert.equal(db.user.withdraw_wallet,"");
  assert.equal(db.user.withdraw_locked_until,0);
  // First save: no lock, withdraw works immediately.
  const first=await call("set_withdraw_wallet",{wallet:WALLET});
  assert.deepEqual([first.result.wallet,first.result.locked_until,first.result.changed],
    [WALLET,0,false]);
  const r=await call("withdraw_reserve",{wallet:WALLET,amount:10000000},"wd-saved-1");
  assert.equal(db.user.balance,40000000);
  const rid=r.result.reservation;
  // Re-saving the same address, then its EQ form: no lock, pending stays.
  for(const form of [WALLET,WALLET_EQ]){
    const again=await call("set_withdraw_wallet",{wallet:form});
    assert.equal(again.result.changed,false);
    assert.equal(again.result.locked_until,0,"same-account re-save never locks");
    assert.equal(db.reservations.get(rid).status,"reserved");
  }
  assert.equal(db.user.withdraw_wallet,WALLET_EQ,"stored form refreshed");
  // Client asking for a different (or invalid) address: refused, no debit.
  await assert.rejects(()=>call("withdraw_reserve",{wallet:WALLET2,amount:10000000}),
    e=>e.code==="wallet_mismatch"&&e.status===403);
  await assert.rejects(()=>call("withdraw_reserve",{wallet:"UQ"+"A".repeat(46),amount:10000000}),
    e=>e.code==="wallet_mismatch");
  assert.equal(db.user.balance,40000000);
  // Change to a different account: 24h lock, pending reservation
  // cancelled and refunded exactly once.
  const ch=await call("set_withdraw_wallet",{wallet:WALLET2});
  assert.equal(ch.result.changed,true);
  assert.equal(ch.result.locked_until,NOW+86400);
  assert.equal(ch.result.cancelled_reservations,1);
  assert.equal(ch.result.refunded,10000000);
  assert.equal(ch.state.withdraw_wallet,WALLET2);
  assert.equal(ch.state.withdraw_locked_until,NOW+86400);
  assert.equal(db.reservations.get(rid).status,"refunded");
  assert.equal(db.user.balance,50000000,"pending withdraw refunded");
  assert.ok(db.entries.has("reservation-refund-"+rid),"refund ledger entry recorded");
  // Locked: withdraw refused even to the saved address, balance untouched.
  await assert.rejects(()=>call("withdraw_reserve",{amount:10000000}),
    e=>e.code==="withdraw_locked"&&/locked until/.test(e.message));
  assert.equal(db.user.balance,50000000);
  // Re-saving the new address during the lock neither extends nor clears it.
  const same=await call("set_withdraw_wallet",{wallet:WALLET2});
  assert.equal(same.result.changed,false);
  assert.equal(same.result.locked_until,NOW+86400);
  // Changing again does not refund the already-refunded reservation twice.
  const back=await call("set_withdraw_wallet",{wallet:WALLET});
  assert.equal(back.result.changed,true);
  assert.equal(back.result.cancelled_reservations,0);
  assert.equal(back.result.refunded,0);
  assert.equal(db.user.balance,50000000,"refund happens exactly once");
});
test("saved GRAM address: withdraw unlocks exactly 24h after a change",async()=>{
  let nowSec=NOW;
  const db=setup({nowMs:()=>nowSec*1000});
  await call("state"); db.user.balance=30000000;
  await call("set_withdraw_wallet",{wallet:WALLET});
  const ch=await call("set_withdraw_wallet",{wallet:WALLET2});
  assert.equal(ch.result.locked_until,NOW+T.WITHDRAW_WALLET_LOCK_SECONDS);
  nowSec=NOW+86399; // one second before unlock
  await assert.rejects(()=>callAt(nowSec,"withdraw_reserve",{wallet:WALLET2,amount:10000000}),
    e=>e.code==="withdraw_locked");
  assert.equal(db.user.balance,30000000);
  nowSec=NOW+86400; // lock expired: withdraw to the saved address works,
  // and the client may omit the wallet — the reservation uses the saved one
  const r=await callAt(nowSec,"withdraw_reserve",{amount:10000000},"wd-unlocked-1");
  assert.equal(r.result.wallet,WALLET2);
  assert.equal(db.user.balance,20000000);
  assert.equal(db.reservations.get(r.result.reservation).wallet,WALLET2);
});
test("transfer by @username: atomic, validated, recipient history",async()=>{
  const db=setup();
  await call("state"); // uid 123, the sender
  await callAs(456,"state"); // the recipient
  db.users.get(456).username="Budi_X";
  db.users.get(456).agent_no=7;
  db.user.balance=1000000;
  // recipient not found (preview and send agree)
  await assert.rejects(()=>call("transfer_preview",{username:"nobody"}),/Recipient not found/);
  await assert.rejects(()=>call("transfer",{username:"nobody",amount:10000000}),/Recipient not found/);
  // preview is case-insensitive and shows the recipient Agent ID
  const pv=await call("transfer_preview",{username:"@budi_x"});
  assert.equal(pv.result.username,"Budi_X");
  assert.equal(pv.result.agent_id,"YAGENT-000007");
  assert.equal(pv.result.is_self,false);
  // self-send is flagged by preview and refused by the server
  db.user.username="SenderOne";
  const pvSelf=await call("transfer_preview",{username:"senderone"});
  assert.equal(pvSelf.result.is_self,true);
  await assert.rejects(()=>call("transfer",{username:"senderone",amount:10000000}),/yourself/);
  // bad amounts
  await assert.rejects(()=>call("transfer",{username:"Budi_X",amount:0}),/whole YAGENT/);
  await assert.rejects(()=>call("transfer",{username:"Budi_X",amount:-5}),/whole YAGENT/);
  await assert.rejects(()=>call("transfer",{username:"Budi_X",amount:1.5}),/whole YAGENT/);
  // insufficient: neither balance moves
  const balBefore=db.user.balance, recBefore=db.users.get(456).balance;
  await assert.rejects(()=>call("transfer",{username:"Budi_X",amount:10000001}),/Insufficient/);
  assert.equal(db.user.balance,balBefore,"rejected transfer changes no sender balance");
  assert.equal(db.users.get(456).balance,recBefore,"rejected transfer changes no recipient balance");
  // below the 10M send minimum: preview and transfer both refuse,
  // and neither balance moves
  await assert.rejects(()=>call("transfer_preview",{username:"Budi_X",amount:9999999}),/Minimum send is 10,000,000 YAGENT/);
  await assert.rejects(()=>call("transfer",{username:"Budi_X",amount:9999999}),/Minimum send is 10,000,000 YAGENT/);
  assert.equal(db.user.balance,balBefore,"below-minimum transfer changes no sender balance");
  assert.equal(db.users.get(456).balance,recBefore,"below-minimum transfer changes no recipient balance");
  // success: exactly the 10M minimum, sender debited, recipient credited
  db.user.balance=20000000;
  const ok=await call("transfer",{username:"budi_x",amount:10000000},"send-key-1");
  assert.equal(ok.result.amount,10000000);
  assert.equal(ok.result.to_username,"Budi_X");
  assert.equal(ok.result.to_agent_id,"YAGENT-000007");
  assert.equal(ok.result.balance_after,10000000);
  assert.equal(db.user.balance,10000000);
  assert.equal(db.users.get(456).balance,10000000);
  // idempotent retry with the same key: no double debit or credit
  await call("transfer",{username:"budi_x",amount:10000000},"send-key-1");
  assert.equal(db.user.balance,10000000,"retried transfer debits once");
  assert.equal(db.users.get(456).balance,10000000,"retried transfer credits once");
  // recipient sees the incoming transfer on their next state load
  const st=await callAs(456,"state");
  assert.equal(st.result.transfers.length,1);
  assert.equal(st.result.transfers[0].amount,10000000);
  assert.equal(st.result.transfers[0].from_display,"@SenderOne");
  // received funds are plain balance: once the 10M withdraw minimum is
  // met they can be withdrawn like any other balance (no new class),
  // to the recipient's own saved GRAM address
  db.users.get(456).balance=10000000;
  await callAs(456,"set_withdraw_wallet",{wallet:WALLET});
  const r=await callAs(456,"withdraw_reserve",{wallet:WALLET,amount:10000000},"wd-after-send-1");
  assert.equal(r.result.amount,10000000);
});
test("migration signed once, bound to user",async()=>{
  const db=setup(); await call("state");
  const mig=signPayload("yagent-migrate-v1",{uid:123,exp:NOW+3600,bal:123947,st:1500009,
    claimed:1,age_claimed:1,spins_used:0,refcount:2,ref_earned:0,
    nft_counts:{common:1},nft_free_used:1,packs:[],stake_ts:NOW-100,last_collect:NOW-100,mine_last:NOW-50});
  const tok=mig.payload+"."+mig.sig;
  const m=await call("migrate",{mig:tok},"migrate-key-1");
  assert.equal(m.result.migrated,true); assert.equal(m.state.bal,123947); assert.equal(m.state.st,1500009);
  const m2=await call("migrate",{mig:tok},"migrate-key-2");
  assert.equal(m2.result.already,true); assert.equal(db.user.balance,123947);
  const bad=signPayload("yagent-migrate-v1",{uid:999,exp:NOW+3600,bal:5,st:0});
  await assert.rejects(()=>call("migrate",{mig:bad.payload+"."+bad.sig},"migrate-key-3"),/does not match/);
});
test("bot credit referral/refund idempotent, caps enforced",async()=>{
  const db=setup(); await call("state");
  const p=signPayload("yagent-bot-credit-v1",{uid:123,amount:500000,type:"referral",idem:"referral-999",exp:NOW});
  const a=await T.handle({action:"bot_credit",...p});
  assert.equal(a.applied,true); assert.equal(db.user.balance,500000); assert.equal(db.user.refcount,1);
  const b=await T.handle({action:"bot_credit",...p});
  assert.equal(b.applied,false); assert.equal(db.user.balance,500000);
  const over=signPayload("yagent-bot-credit-v1",{uid:123,amount:500001,type:"referral",idem:"referral-1000",exp:NOW});
  await assert.rejects(()=>T.handle({action:"bot_credit",...over}),/Invalid credit/);
});
test("web login widget auth + session shares ledger",async()=>{
  const db=setup();
  const auth={id:123,first_name:"Test",username:"tester",auth_date:NOW};
  const check=Object.keys(auth).sort().map(k=>`${k}=${auth[k]}`).join("\n");
  const secret=crypto.createHash("sha256").update("test-token").digest();
  auth.hash=crypto.createHmac("sha256",secret).update(check).digest("hex");
  assert.equal(T.validateTelegramLogin(auth,"test-token",NOW).id,123);
  assert.throws(()=>T.validateTelegramLogin({...auth,username:"evil"},"test-token",NOW),/Invalid Telegram login/);
  const login=await T.handle({action:"web_login",webAuth:auth});
  assert.ok(login.webSession); assert.equal(login.webUser.id,123);
  assert.equal(T.validateWebSession(login.webSession,"test-token",NOW).id,123);
  assert.throws(()=>T.validateWebSession(login.webSession+"x","test-token",NOW),/session expired/);
  const st=await T.handle({action:"state",webSession:login.webSession});
  assert.equal(st.state.bal,db.user.balance);
});
test("card_upload hosts the Agent ID PNG at a stable real URL",async()=>{
  const db=setup(); await call("state");
  // No username yet: the card does not exist, so no upload is allowed.
  const png=fs.readFileSync(path.join(__dirname,"../agent-id-example.png"));
  const du="data:image/png;base64,"+png.toString("base64");
  assert.ok(png.length>T.CARD_MAX_PNG_BYTES/4,"example PNG is realistically large");
  await assert.rejects(()=>call("card_upload",{image:du}),/Choose your username/);
  await call("set_username",{username:"cardtester"});
  const a=await call("card_upload",{image:du});
  assert.match(a.result.url,/^\/api\/card\?code=[0-9a-f]{18}$/,"hosted URL with 18-hex code");
  assert.equal(db.cards.get(123).png.length,png.length,"PNG bytes stored");
  // Re-upload keeps the same code (old links keep working) and replaces bytes.
  const b=await call("card_upload",{image:du});
  assert.equal(b.result.code,a.result.code,"code stable across re-uploads");
  // Not a PNG, and an oversized payload, are both refused.
  await assert.rejects(()=>call("card_upload",{image:"data:image/png;base64,"+Buffer.from("hello world, not a png at all, padding padding").toString("base64")}),/not a PNG|valid size/);
  await assert.rejects(()=>call("card_upload",{image:"data:image/png;base64,"+Buffer.alloc(T.CARD_MAX_PNG_BYTES+1).toString("base64")}),/valid size/);
  await assert.rejects(()=>call("card_upload",{image:"not-a-data-url"}),/PNG image/);
});

test("synced history: own rows only, types/order, tap aggregation, withdrawals",async()=>{
  const db=setup(); await call("state");
  // Another user's rows must never leak into this user's history.
  db.entries.set("other-1",{type:"welcome",amount:500000,meta:{},telegram_id:999,key:"other-1",created_at:NOW-5000});
  db.entries.set("noise-1",{type:"migrate",amount:123,meta:{},telegram_id:123,key:"noise-1",created_at:NOW-4000});
  const w=await call("welcome");
  assert.ok(Array.isArray(w.result.history),"mutating action returns history immediately");
  assert.equal(w.result.history[0].type,"welcome");
  assert.equal(w.result.history[0].amount,500000);
  assert.ok(!w.result.history.some(r=>r.type==="migrate"),"migrate duplicate excluded");
  // Tap batches collapse into one row per WIB day.
  await call("tap",{count:100});
  await call("tap",{count:100});
  db.user.balance=20000000;
  const st=await call("stake",{amount:500000});
  const types=st.result.history.map(r=>r.type);
  assert.equal(types[0],"stake","newest first");
  assert.equal(types.filter(t=>t==="tap").length,1,"tap batches aggregated");
  assert.equal(st.result.history.find(r=>r.type==="tap").amount,200);
  assert.ok(types.includes("welcome"));
  // State load returns the identical history (mini app = web).
  const s1=await call("state"), s2=await call("state");
  assert.deepEqual(s1.result.history,st.result.history);
  assert.deepEqual(s2.result.history,s1.result.history);
  assert.ok(Array.isArray(s1.result.withdrawals));
  // Withdraw reservation appears in history + withdrawals, own rows only.
  db.user.withdraw_wallet=WALLET;
  const wd=await call("withdraw_reserve",{amount:10000000});
  assert.equal(wd.result.history[0].type,"withdraw_reserve");
  assert.equal(wd.result.history[0].amount,-10000000);
  assert.equal(wd.result.withdrawals.length,1);
  assert.equal(wd.result.withdrawals[0].status,"reserved");
  assert.equal(wd.result.withdrawals[0].amount,10000000);
  const other=await callAs(999,"state");
  assert.ok(other.result.history.every(r=>r.key!=="other-1"||r.type==="welcome"));
  assert.equal(other.result.withdrawals.length,0,"no other user's withdrawals");
  // Meta whitelist: counterparty telegram_id never leaves the server.
  db.entries.set("in-1",{type:"transfer_in",amount:10000000,
    meta:{from_uid:456,from_display:"@Ani",from_agent_id:"YAGENT-000002"},
    telegram_id:123,key:"in-1",created_at:NOW+10});
  const s3=await call("state");
  const tin=s3.result.history.find(r=>r.type==="transfer_in");
  assert.equal(tin.meta.from_display,"@Ani");
  assert.equal(tin.meta.from_uid,undefined,"from_uid stripped");
  assert.equal(s3.result.transfers[0].from_display,"@Ani","transfers back-compat");
});
