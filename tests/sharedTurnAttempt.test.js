const test=require("node:test");
const assert=require("node:assert/strict");
const {SharedAppServerBinding}=require("../dist/sharedAppServerBinding");
const {SharedTurnAttempt}=require("../dist/sharedTurnAttempt");
const S="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",W="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const A="11111111-1111-4111-8111-111111111111",B="22222222-2222-4222-8222-222222222222";
const T="33333333-3333-4333-8333-333333333333",N="44444444-4444-4444-8444-444444444444";
function fixture(){
  const binding=new SharedAppServerBinding(S,W);
  binding.observeClient({id:1,method:"initialize"});
  binding.observeServer({id:1,result:{}});
  binding.observeClient({id:2,method:"thread/resume",params:{threadId:A}});
  binding.observeServer({id:2,result:{thread:{id:A}}});
  const snapshot=binding.capture(A);
  assert(snapshot);
  let identity={serverInstance:S,windowInstance:W,writerInstance:B};
  const expected={threadId:A,turnId:T,status:"failed"};
  const calls=[];
  const port={
    identity:()=>identity,
    async readLatest(threadId){calls.push(["read",threadId]);return {...expected};},
    async startTurn(threadId){calls.push(["start",threadId]);return {turnId:N};}
  };
  return {binding,snapshot,port,expected,calls,setIdentity:v=>{identity=v;},
    attempt:guard=>new SharedTurnAttempt(binding,snapshot,port,expected,guard??(async()=>{calls.push(["guard"]);}))};
}
test("shared attempt checks pinned exact latest, executes final guard, and submits once",async()=>{
  const h=fixture(),a=h.attempt();
  assert.deepEqual(await a.execute(),{status:"accepted",turnId:N});
  assert.deepEqual(h.calls,[["read",A],["guard"],["start",A]]);
  await assert.rejects(a.execute(),/already used/);
});
test("different server/window/writer identities and a disconnected channel cannot dispatch",async()=>{
  for(const v of [undefined,{serverInstance:B,windowInstance:W,writerInstance:N},{serverInstance:S,windowInstance:B,writerInstance:N}]){
    const h=fixture();h.setIdentity(v);
    assert.deepEqual(await h.attempt().execute(),{status:"not_sent",reason:"writer_changed"});
    assert.deepEqual(h.calls,[]);
  }
  const h=fixture(),a=h.attempt(async()=>h.setIdentity({serverInstance:S,windowInstance:W,writerInstance:N}));
  assert.deepEqual(await a.execute(),{status:"not_sent",reason:"writer_changed"});
  assert.deepEqual(h.calls,[["read",A]]);
});
test("wrong latest identity or status never submits, even on same server",async()=>{
  for(const changed of [{threadId:B},{turnId:N},{status:"completed"}]){
    const h=fixture();h.port.readLatest=async()=>({...h.expected,...changed});
    assert.deepEqual(await h.attempt().execute(),{status:"not_sent",reason:"history_changed"});
    assert.deepEqual(h.calls,[]);
  }
});
test("binding changes during read or final guard fence unsent submission",async()=>{
  const h=fixture(),read=h.port.readLatest;
  h.port.readLatest=async id=>{const v=await read(id);h.binding.observeServer({method:"turn/started",params:{threadId:A}});return v;};
  assert.deepEqual(await h.attempt().execute(),{status:"not_sent",reason:"binding_changed"});
  const g=fixture();
  assert.deepEqual(await g.attempt(async()=>g.binding.close()).execute(),{status:"not_sent",reason:"binding_changed"});
  assert.deepEqual(g.calls,[["read",A]]);
});
test("preflight errors are known-unsent; all errors at start boundary are unknown",async()=>{
  const h=fixture();
  assert.deepEqual(await h.attempt(async()=>{throw Error("input evidence changed");}).execute(),{status:"not_sent",reason:"preflight_failed"});
  assert.deepEqual(h.calls,[["read",A]]);
  for(const start of [()=>{throw Error("before write?");},async()=>{throw Error("socket disconnected");},async()=>({}),async()=>({turnId:T})]){
    const g=fixture();g.port.startTurn=start;
    const a=g.attempt();assert.deepEqual(await a.execute(),{status:"delivery_unknown"});
    await assert.rejects(a.execute(),/already used/);
  }
});
test("concurrent execute cannot acquire a second attempt while the first waits",async()=>{
  const h=fixture();let release;
  const a=h.attempt(()=>new Promise(resolve=>{release=resolve;}));
  const first=a.execute();
  await assert.rejects(a.execute(),/already used/);
  release();assert.equal((await first).status,"accepted");
  assert.equal(h.calls.filter(x=>x[0]==="start").length,1);
});
