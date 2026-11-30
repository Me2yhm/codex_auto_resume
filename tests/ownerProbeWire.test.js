const assert=require("node:assert/strict");
const test=require("node:test");
const fs=require("node:fs/promises");
const path=require("node:path");
const os=require("node:os");
const net=require("node:net");
const crypto=require("node:crypto");
const {loadWithMocks,createVscodeMock}=require("./helpers/controllerHarness");

const A="11111111-1111-4111-8111-111111111111";
const B="22222222-2222-4222-8222-222222222222";
const C="33333333-3333-4333-8333-333333333333";
function encode(value){
  const payload=Buffer.from(JSON.stringify(value));
  const frame=Buffer.alloc(4+payload.length);
  frame.writeUInt32LE(payload.length,0);payload.copy(frame,4);return frame;
}
async function fixture(t,options={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"codex-owner-wire-"));
  const endpoint=process.platform==="win32"?"\\\\.\\pipe\\codex-owner-probe-"+crypto.randomUUID():path.join(root,"p.sock");
  const bundle=path.join(root,"bundle.js");
  await fs.writeFile(bundle,'({"thread-owner-discovery":1})');
  const frames=[],sockets=new Set();
  const owners=new Map([[A,"private-owner-one"],[B,"private-owner-one"]]);
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on("close",()=>sockets.delete(socket));socket.on("error",()=>{});
    let buffer=Buffer.alloc(0);
    socket.on("data",chunk=>{
      buffer=Buffer.concat([buffer,chunk]);
      while(buffer.length>=4){
        const size=buffer.readUInt32LE(0);
        if(buffer.length<4+size)return;
        const frame=JSON.parse(buffer.subarray(4,4+size).toString("utf8"));
        buffer=buffer.subarray(4+size);
        frames.push(frame);
        if(frame.type!=="request")continue;
        if(frame.method==="initialize"){
          socket.write(encode({type:"response",requestId:frame.requestId,method:frame.method,resultType:"success",result:{clientId:"diagnostic-client"}}));
          // A real server may ask this observer to handle a conversation.
          socket.write(encode({type:"client-discovery-request",requestId:"synthetic-owner-request"}));
          continue;
        }
        if(frame.method!=="thread-owner-discovery"){socket.destroy();continue;}
        const response={type:"response",requestId:frame.requestId,method:frame.method,resultType:"success"};
        const owner=owners.get(frame.params.conversationId);
        if(options.malformed==="resultType")response.resultType="unexpected";
        else if(options.malformed==="method"){response.method="wrong-method";response.handledByClientId=owner;}
        else if(options.malformed==="self")response.handledByClientId="diagnostic-client";
        else if(options.malformed==="missing"){}
        else if(owner)response.handledByClientId=owner;
        else {response.resultType="error";response.error="no-client-found";}
        const reply=encode(response);
        socket.write(reply.subarray(0,3));
        socket.write(reply.subarray(3));
      }
    });
  });
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});});
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(endpoint,resolve);});
  const vscode=createVscodeMock();
  vscode.extensions.getExtension=()=>({extensionPath:root,packageJSON:{main:"bundle.js",version:"fixture"}});
  const ipc=loadWithMocks(path.resolve(__dirname,"../dist/codexUiIpc.js"),{vscode});
  return {ipc,endpoint,frames,owners,vscode};
}
test("real local IPC transport: repeated owner observations identify owner changes without sending or mounting",async t=>{
  const h=await fixture(t);
  const first=await h.ipc.probeCodexUiOwners([A,B,C],h.endpoint);
  h.owners.set(A,"private-owner-two");
  h.owners.delete(B);
  const second=await h.ipc.probeCodexUiOwners([A,B,C],h.endpoint);
  assert.equal(first.status,"ready");
  assert.equal(second.status,"ready");
  assert.deepEqual(first.rows.map(x=>x.status),["owner_found","owner_found","no_owner"]);
  assert.deepEqual(second.rows.map(x=>x.status),["owner_found","no_owner","no_owner"]);
  assert.equal(first.rows[0].ownerFingerprint,first.rows[1].ownerFingerprint);
  assert.notEqual(first.rows[0].ownerFingerprint,second.rows[0].ownerFingerprint);
  assert.deepEqual(h.frames.filter(x=>x.type==="request").map(x=>x.method),
    ["initialize","thread-owner-discovery","thread-owner-discovery","thread-owner-discovery",
      "initialize","thread-owner-discovery","thread-owner-discovery","thread-owner-discovery"]);
  assert.ok(h.frames.filter(x=>x.type==="client-discovery-response").every(x=>x.response.canHandle===false));
  assert.equal(h.frames.filter(x=>x.type==="client-discovery-response").length,2);
  assert.equal(h.vscode.executedCommands.length,0);
  for(const secret of [A,B,C,"private-owner-one","private-owner-two",h.endpoint])assert.ok(!JSON.stringify([first,second]).includes(secret));
});
for(const malformed of ["resultType","method","self","missing"]){
 test("real local IPC transport rejects malformed owner response "+malformed,async t=>{
   const h=await fixture(t,{malformed});
   const result=await h.ipc.probeCodexUiOwners([A,B],h.endpoint);
   assert.equal(result.status,"transport_unavailable");
   assert.deepEqual(result.rows,[{status:"unavailable"},{status:"not_queried"}]);
   assert.deepEqual(h.frames.filter(x=>x.type==="request").map(x=>x.method),["initialize","thread-owner-discovery"]);
 });
}
