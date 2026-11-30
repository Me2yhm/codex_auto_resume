const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path");
const {decide,validInvocation,rejectedResumeFields,rejectedConfigFields}=require("../scripts/probe-ide-bridge.cjs");
const A="11111111-1111-4111-8111-111111111111";
test("IDE fixture bridge allows only exact synthetic read and resume plus safe setup",()=>{
  const q=(method,params={})=>decide({id:1,method,params},A);
  assert(q("initialize"));
  assert(q("thread/list"));
  assert(q("thread/resume",{threadId:A,excludeTurns:true}));
  assert(q("thread/read",{threadId:A,includeTurns:true}));
  assert(q("account/read",{refreshToken:false}));
  assert(!q("thread/resume",{threadId:A,modelProvider:"openai"}));
  assert(!q("thread/resume",{threadId:A,cwd:"other"}));
  assert(!q("thread/read",{threadId:"other"}));
  for(const name of ["turn/start","thread/start","thread/fork","account/login/start","account/rateLimits/read","config/write","item/commandExecution/requestApproval"])
    assert(!q(name));
  assert(!q("account/read",{refreshToken:true}));
  assert(!decide({id:1,result:{approved:true}},A));
});
test("IDE fixture launcher accepts only the observed startup invocation",()=>{
  const args=["-c","features.code_mode_host=true","-c","features.windows_sandbox_service=true","app-server","--analytics-default-enabled"];
  assert(validInvocation(args));
  assert(!validInvocation([...args,"--listen","ws://0.0.0.0:8080"]));
  assert(!validInvocation(["app-server"]));
  assert(!validInvocation(["login"]));
});

test("official resume metadata is accepted only when it matches the private fixture",()=>{
  const fixture={workspace:path.resolve("isolated-fixture","workspace"),rolloutPath:path.resolve("isolated-fixture","codex","sessions","fixture.jsonl")};
  const params={threadId:A,history:null,path:fixture.rolloutPath,model:null,modelProvider:"fixture",
    cwd:fixture.workspace,excludeTurns:true,initialTurnsPage:{limit:5,itemsView:"full",sortDirection:"desc"},
    approvalPolicy:"never",sandbox:"read-only",approvalsReviewer:"user",config:{}};
  const q=p=>decide({id:1,method:"thread/resume",params:p},A,fixture);
  assert(q(params));
  for(const change of [{cwd:path.resolve("other")},{path:path.resolve("other.jsonl")},{modelProvider:"openai"},
    {sandbox:"workspace-write"},{approvalPolicy:"on-request"},{config:{model_provider:"openai"}},
    {permissions:":danger-full-access"},{initialTurnsPage:{limit:999,itemsView:"full",sortDirection:"desc"}}]){
    assert(!q({...params,...change}));
  }
  assert.deepEqual(rejectedResumeFields({...params,modelProvider:"openai",sandbox:"workspace-write"},A,fixture),["modelProvider","sandbox"]);
});

test("fixture resume accepts bounded personality/reasoning settings, not arbitrary config or capability changes",()=>{
  const q=config=>decide({id:1,method:"thread/resume",params:{threadId:A,personality:"pragmatic",config}},A);
  assert(q({model_reasoning_effort:"medium",model_reasoning_summary:"auto",features:{plugins:false},mcp_servers:{}}));
  assert(!q({model_provider:"openai"}));
  assert(!q({model_providers:{fixture:{base_url:"https://external.example"}}}));
  assert(!q({features:{plugins:true}}));
  assert(!q({approval_policy:"on-request"}));
  assert(!q({sandbox_mode:"danger-full-access"}));
  assert(!q({mcp_servers:{external:{command:"other"}}}));
  assert(!q({profile:"production"}));
  assert.deepEqual(rejectedConfigFields({model_reasoning_effort:"medium",sandbox_mode:"workspace-write",profile:"x"}),["sandbox_mode","profile"]);
});

test("fixture accepts Pages tool disablement only, never enablement or approval",()=>{
  const key="apps.connector_openai_pages.tools";
  assert.deepEqual(rejectedConfigFields({[key]:{"chatgpt_space.create_canvas":{enabled:false}}}),[]);
  for(const value of [{"chatgpt_space.create_canvas":{enabled:true}},
    {"chatgpt_space.create_canvas":{enabled:false,approval_mode:"auto"}},
    {"other.connector":{enabled:false}},{"chatgpt_space.create_canvas":false},[]])
    assert.deepEqual(rejectedConfigFields({[key]:value}),[key]);
});
