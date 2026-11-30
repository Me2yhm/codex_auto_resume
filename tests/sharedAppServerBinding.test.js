const test=require("node:test");
const assert=require("node:assert/strict");
const {SharedAppServerBinding}=require("../dist/sharedAppServerBinding");
const SERVER="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WINDOW="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const A="11111111-1111-4111-8111-111111111111", B="22222222-2222-4222-8222-222222222222";
function open(server=SERVER,window=WINDOW){
  const b=new SharedAppServerBinding(server,window);
  b.observeClient({id:1,method:"initialize",params:{}});
  b.observeServer({id:1,result:{}});
  return b;
}
function request(b,id,thread=A,extra={}){
  b.observeClient({id,method:"thread/resume",params:{threadId:thread,cwd:"private",...extra}});
}
function response(b,id,thread=A,extra={}){
  b.observeServer({id,result:{thread:{id:thread},model:"fixture",approvalPolicy:"never",...extra}});
}
function subscribe(b,id=2,thread=A){request(b,id,thread);response(b,id,thread);return b.capture(thread);}
test("read/list visibility never establishes a shared binding, exact resume does",()=>{
  const b=open();
  b.observeClient({id:2,method:"thread/read",params:{threadId:A}});
  b.observeServer({id:2,result:{thread:{id:A}}});
  assert.equal(b.capture(A),undefined);
  request(b,3);response(b,3,B);
  assert.equal(b.capture(A),undefined);
  const s=subscribe(b,4);
  assert(s&&b.isCurrent(s));
  assert.equal(s.threadId,A);
  assert.equal(b.capture(B),undefined);
  assert.match(s.contextFingerprint,/^[a-f0-9]{64}$/);
  assert(!JSON.stringify(s).includes("private"));
  assert(Object.isFrozen(s));
});
test("out-of-order resume, later cancellation and rejected resume cannot resurrect a prior subscription",()=>{
  const b=open();
  request(b,2);request(b,3);
  response(b,2);assert.equal(b.capture(A),undefined);
  response(b,3);const s=b.capture(A);assert(s);
  request(b,4);
  b.observeClient({id:5,method:"thread/unsubscribe",params:{threadId:A}});
  b.observeServer({id:5,result:{}});
  response(b,4);assert(!b.isCurrent(s));assert.equal(b.capture(A),undefined);
  request(b,6);b.observeServer({id:6,error:{code:-32600}});assert.equal(b.capture(A),undefined);
});
test("same thread on another server/window/connection cannot satisfy old lease",()=>{
  const b=open(),s=subscribe(b);
  assert(s);
  for(const c of [open(),open(B,WINDOW),open(SERVER,B)]){
    assert(subscribe(c));assert(!c.isCurrent(s));
  }
  b.close();assert(!b.isCurrent(s));
  request(b,3);response(b,3);assert.equal(b.capture(A),undefined);
});
test("turn events fence stale snapshots while independent exact subscriptions stay separate",()=>{
  const b=open(),s=subscribe(b),other=subscribe(b,3,B);
  assert(b.isCurrent(s));assert(b.isCurrent(other));
  b.observeServer({method:"turn/started",params:{threadId:A,turn:{id:"fixture"}}});
  assert(!b.isCurrent(s));assert(b.isCurrent(other));
  const current=b.capture(A);assert(current);
  b.observeServer({method:"turn/completed",params:{threadId:A,turn:{id:"fixture"}}});
  assert(!b.isCurrent(current));assert(b.capture(A));
  b.observeServer({method:"thread/closed",params:{threadId:A}});
  assert.equal(b.capture(A),undefined);
});
test("outstanding approvals and unrecognized mutations block evidence until a fresh resume",()=>{
  const b=open(),s=subscribe(b);
  b.observeServer({id:"approval",method:"item/commandExecution/requestApproval",params:{threadId:A}});
  assert(!b.isCurrent(s));
  request(b,3);response(b,3);assert.equal(b.capture(A),undefined);
  b.observeClient({id:"approval",result:{decision:"decline"}});
  assert.equal(b.capture(A),undefined);
  const fresh=subscribe(b,4);assert(fresh);
  b.observeClient({id:5,method:"thread/unknown/read",params:{threadId:A}});
  assert(!b.isCurrent(fresh));
  request(b,6);response(b,6);assert.equal(b.capture(A),undefined);
  b.observeServer({id:5,result:{}});assert.equal(b.capture(A),undefined);
  assert(subscribe(b,7));
});
test("unknown scoped mutations and account changes invalidate all previously observed bindings",()=>{
  const b=open(),s=subscribe(b),other=subscribe(b,3,B);
  b.observeClient({id:4,method:"future/config/change",params:{threadId:A}});
  b.observeServer({id:4,result:{}});
  assert(!b.isCurrent(s));assert(!b.isCurrent(other));
  const fresh=subscribe(b,5,B);
  b.observeServer({method:"account/updated",params:{}});
  assert(!b.isCurrent(fresh));
});
test("duplicate request IDs or unknown response identity retire connection permanently",()=>{
  const b=open(),s=subscribe(b);
  b.observeClient({id:3,method:"thread/read",params:{threadId:A}});
  b.observeClient({id:3,method:"thread/read",params:{threadId:A}});
  assert(!b.connected);assert(!b.isCurrent(s));
  const c=open();c.observeServer({id:77,result:{}});assert(!c.connected);
});

test("actual IDE startup can pipeline only safe reads behind initialize",()=>{
  const b=new SharedAppServerBinding(SERVER,WINDOW);
  b.observeClient({id:1,method:"initialize",params:{}});
  b.observeClient({id:2,method:"config/read",params:{}});
  assert(!b.connected);assert.equal(b.capture(A),undefined);
  b.observeServer({id:1,result:{}});
  b.observeServer({id:2,result:{}});
  assert(b.connected);assert(subscribe(b,3));
  const c=new SharedAppServerBinding(SERVER,WINDOW);
  c.observeClient({id:1,method:"initialize"});
  request(c,2);
  c.observeServer({id:1,result:{}});response(c,2);
  assert(!c.connected);assert.equal(c.capture(A),undefined);
  const d=new SharedAppServerBinding(SERVER,WINDOW);
  d.observeClient({id:1,method:"config/read"});
  d.observeClient({id:2,method:"initialize"});
  d.observeServer({id:2,result:{}});
  assert(!d.connected);
  const e=new SharedAppServerBinding(SERVER,WINDOW);
  e.observeClient({id:1,method:"initialize"});
  e.observeClient({id:2,method:"config/read"});
  e.observeServer({id:1,error:{code:-32600}});
  e.observeServer({id:2,result:{}});
  assert(!e.connected);
});
