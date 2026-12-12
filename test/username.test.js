"use strict";
/* Custom username, chosen once before the Agent ID card and PERMANENT
   (tone, 2026-12-12 — this replaced the first version where changing was
   allowed and freed the old name; the tests below assert the new rule):
   server validation, case-insensitive uniqueness, reserved names, race
   conflict via the unique index, and every second set refused locked.
   The fake mirrors the Postgres pieces the code relies on (lower(username)
   unique index raising 23505, AND username IS NULL touching no row). */
const test=require("node:test"), assert=require("node:assert"), crypto=require("crypto");
process.env.BOT_TOKEN="test-token"; process.env.DATABASE_URL="postgres://fake";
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
    last_stake_collect:0,nft_counts:{},nft_free_used:false,packs:[],agent_no:null,username:null,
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
    if(sql.includes("lower(username)=lower($1)")){
      const o=[...d.users.values()].find(u=>u.username&&
        u.username.toLowerCase()===String(params[0]).toLowerCase());
      return {rows:o?[{telegram_id:o.telegram_id}]:[]};
    }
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
    if(sql.includes("agent_no=nextval")){
      const u=d.users.get(params[0]);
      if(!u || u.agent_no) return {rows:[],rowCount:0};
      u.agent_no=++d.seq;
      return {rows:[{agent_no:u.agent_no}],rowCount:1};
    }
    if(sql.includes("type='transfer_in'")) return {rows:[]}; // no transfers in this suite
    if(sql.includes("SET username=$2")){
      const u=d.users.get(params[0]), name=params[1];
      if(sql.includes("username IS NULL") && u.username)
        return {rows:[],rowCount:0}; // permanent: the UPDATE touches nothing
      const clash=[...d.users.values()].some(x=>x.telegram_id!==params[0]&&x.username&&
        x.username.toLowerCase()===name.toLowerCase());
      if(clash){ const e=new Error("duplicate key value violates unique constraint");
        e.code="23505"; throw e; } // ledger_users_username_uidx
      u.username=name;
      return {rows:[],rowCount:1};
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
const call=(uid,action,extra={})=>T.handle({initData:initData(uid),action,...extra});
const codeOf=async p=>{ try{ await p; return "ok"; }catch(e){ return e.code; } };

test("username format rules",()=>{
  const f=T.checkUsernameFormat;
  assert.equal(f("Tone_Agent7").name,"Tone_Agent7");
  assert.equal(f("@sabi").name,"sabi");           // leading @ stripped
  assert.equal(f("ab").code,"username_invalid");  // too short
  assert.equal(f("a".repeat(21)).code,"username_invalid");
  assert.equal(f("7agent").code,"username_invalid");   // starts with digit
  assert.equal(f("_agent").code,"username_invalid");   // starts with underscore
  assert.equal(f("ag ent").code,"username_invalid");
  assert.equal(f("ag-ent").code,"username_invalid");
  assert.equal(f("ag__ent").code,"username_invalid");  // double underscore
  assert.equal(f("agent_").code,"username_invalid");   // trailing underscore
  assert.equal(f("").code,"username_invalid");
  assert.equal(f(42).code,"username_invalid");
  for(const r of ["admin","ADMIN","administrator","yagent","y_agent","YAGENTCOIN",
      "official","support","team","moderator","mod","system","telegram",
      "theagentyoubot","yagent_official","agentforyou"])
    assert.equal(f(r).code,"username_reserved",r);
  assert.equal(f("fuckyou").code,"username_reserved");
  assert.equal(f("kontol123").code,"username_reserved");
  assert.equal(f("yagentfan").name,"yagentfan"); // fans are not impersonation
});

test("chosen once, then permanent: uniqueness, conflict, every change locked",async()=>{
  setup();
  // before choosing: availability is open, reserved/invalid still refused
  assert.equal((await call(111,"username_check",{username:"Tone7"})).result.available,true);
  assert.equal((await call(111,"username_check",{username:"admin"})).result.code,"username_reserved");
  // first set creates the card identity
  const a=await call(111,"set_username",{username:"Tone7"});
  assert.equal(a.state.username,"Tone7");
  assert.equal(a.result.username,"Tone7");
  assert.equal(a.result.created,true);
  // a second set is refused locked — free name, same name, case-only, anything
  assert.equal(await codeOf(call(111,"set_username",{username:"brand_new_name"})),"username_locked");
  assert.equal(await codeOf(call(111,"set_username",{username:"Tone7"})),"username_locked");
  assert.equal(await codeOf(call(111,"set_username",{username:"TONE7"})),"username_locked");
  assert.equal(await codeOf(call(111,"set_username",{username:"9bad"})),"username_locked");
  // the name is untouched, and the check endpoint says permanent too
  assert.equal((await call(111,"state")).state.username,"Tone7");
  const locked=await call(111,"username_check",{username:"whatever"});
  assert.equal(locked.result.available,false);
  assert.equal(locked.result.code,"username_locked");
  assert.equal(locked.result.username,"Tone7");
  // nobody else can take it, in any case, and no owner data leaks
  const taken=await call(222,"username_check",{username:"tOnE7"});
  assert.equal(taken.result.available,false);
  assert.equal(taken.result.code,"username_taken");
  assert.equal(JSON.stringify(taken.result).includes("111"),false);
  assert.equal(await codeOf(call(222,"set_username",{username:"tone7"})),"username_taken");
  assert.equal(await codeOf(call(222,"set_username",{username:"official"})),"username_reserved");
  assert.equal(await codeOf(call(222,"set_username",{username:"9bad"})),"username_invalid");
  // failed attempts did not lock user 222: their first real choice still works
  assert.equal((await call(222,"set_username",{username:"sabina_x"})).state.username,"sabina_x");
  assert.equal(await codeOf(call(222,"set_username",{username:"Tone7"})),"username_locked");
  // state carries the permanent username; agent number untouched
  const st=await call(111,"state");
  assert.equal(st.state.username,"Tone7");
  assert.equal(st.state.agent_id,"YAGENT-000001");
});

test("username actions require authentication",async()=>{
  setup();
  assert.equal(await codeOf(T.handle({action:"set_username",username:"sabi"})),"invalid_init_data");
  assert.equal(await codeOf(T.handle({action:"username_check",username:"sabi"})),"invalid_init_data");
});
