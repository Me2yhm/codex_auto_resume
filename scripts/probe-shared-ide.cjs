#!/usr/bin/env node
"use strict";
// Disposable actual official IDE host experiment; no production settings.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto");
const assert=require("node:assert/strict");
const {spawnSync}=require("node:child_process");
const {createFixtureModel}=require("./probe-fixture-model.cjs");
const {isolatedEnvironment,classify,socketEntryPresent,protectFixtureRoot,childProcess,proxy,stop,removeFixture,CONFIG,FIXTURE_INPUT}=require("./probe-shared-app-server.cjs");
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function json(file,obj){fs.writeFileSync(file,JSON.stringify(obj,null,2),{flag:"wx"});}
function read(file){try{return JSON.parse(fs.readFileSync(file,"utf8"));}catch{return undefined;}}
function file(file){try{return fs.statSync(file).isFile();}catch{return false;}}
function redactDiagnostic(value){return String(value||"").slice(-2500).replaceAll(process.env.USERPROFILE||"<home>","<user-home>").replace(/[0-9a-f]{32,}/gi,"<redacted-id>").replace(/https?:\/\/\S+/g,"<url>");}
async function until(fn,timeout=30000){const end=Date.now()+timeout;while(Date.now()<end){const value=fn();if(value)return value;await delay(200);}return undefined;}
function runSync(binary,args,options={}){
  const res=spawnSync(binary,args,{...options,windowsHide:true,shell:false,timeout:120000});
  return res.error?null:res.status;
}
async function run(code,official){
  assert.equal(process.platform,"win32","This experiment targets Windows only");
  assert(path.isAbsolute(code)&&file(code)&&path.isAbsolute(official));
  const manifest=read(path.join(official,"package.json"));
  assert(manifest?.publisher==="openai"&&manifest?.name==="chatgpt");
  const binary=path.join(official,"bin","windows-x86_64","codex.exe");
  assert(file(binary));
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"car-ide-"));
  const report={result:"FAIL",stage:"fixture_setup",checks:{},requests:[],realConversationTargets:0,fixtureModelRequests:0};
  let server,a,ide,model;
  try{
    protectFixtureRoot(root);
    const env=isolatedEnvironment(root),socket=path.join(root,"probe.sock");
    model=await createFixtureModel();
    fs.writeFileSync(path.join(env.CODEX_HOME,"config.toml"),CONFIG.replace("http://127.0.0.1:1/v1",model.baseUrl),{flag:"wx"});
    report.stage="prepare_official_copy";
    const extensions=path.join(root,"extensions"),copy=path.join(extensions,"openai.chatgpt-"+manifest.version);
    for(const dir of [extensions,copy,path.join(root,"bridge"),path.join(root,"workspace"),path.join(root,"probe"),path.join(root,"user-data","User")])fs.mkdirSync(dir,{recursive:true});
    const systemRoot=process.env.SystemRoot||process.env.WINDIR;
    const robocopy=path.join(systemRoot,"System32","robocopy.exe");
    const copyStatus=runSync(robocopy,[official,copy,"/E","/XJ","/R:0","/W:0","/NFL","/NDL","/NJH","/NJS","/NP"],{env:process.env,stdio:"ignore"});
    assert(copyStatus!==null&&copyStatus<8,"Official fixture copy failed");
    assert.equal(read(path.join(copy,"package.json")).version,manifest.version);
    report.checks.officialCopy=true;
    const bridge=path.join(root,"bridge"),probeDir=path.join(root,"probe");
    for(const name of ["probe-ide-bridge.cjs","probe-websocket.cjs","probe-shared-app-server.cjs","probe-fixture-model.cjs","probe-ide-launcher.cs"])
      fs.copyFileSync(path.join(__dirname,name),path.join(bridge,name));
    for(const name of ["sharedAppServerBinding.js","sharedTurnAttempt.js"])
      fs.copyFileSync(path.resolve(__dirname,"../dist",name),path.join(bridge,name));
    fs.copyFileSync(path.join(__dirname,"probe-ide-driver.cjs"),path.join(probeDir,"extension.js"));
    json(path.join(probeDir,"package.json"),{name:"car-ide-probe",publisher:"local-test",version:"0.0.1",engines:{vscode:"^1.100.0"},main:"./extension.js",activationEvents:[]});
    // Also register the probe in the isolated extension directory for VS Code
    // versions that require the test extension to be discoverable there.
    fs.cpSync(probeDir,path.join(extensions,"local-test.car-ide-probe-0.0.1"),{recursive:true});
    const token=crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(path.join(bridge,"token.txt"),token,{flag:"wx"});
    fs.writeFileSync(path.join(bridge,"node-path.txt"),process.execPath,{flag:"wx"});
    const launcher=path.join(bridge,"fixture-cli.exe");
    const compiler=path.join(systemRoot,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
    report.stage="compile_launcher";
    assert.equal(runSync(compiler,["/nologo","/target:exe","/out:"+launcher,path.join(bridge,"probe-ide-launcher.cs")],{env:process.env,stdio:"ignore"}),0,"Fixture launcher compilation failed");
    json(path.join(root,"user-data","User","settings.json"),{
      "chatgpt.cliExecutable":launcher,"chatgpt.runCodexInWindowsSubsystemForLinux":false,
      "chatgpt.openOnStartup":false,"extensions.autoUpdate":false,"extensions.autoCheckUpdates":false,
      "update.mode":"none","telemetry.telemetryLevel":"off","security.workspace.trust.enabled":false,
      "workbench.startupEditor":"none","window.restoreWindows":"none","http.proxy":"http://127.0.0.1:1"
    });
    report.stage="start_private_server";
    server=childProcess(binary,["app-server","--listen","unix://"+socket],env,root);
    server.child.stdout.resume();
    assert(await until(()=>socketEntryPresent(root)&&!server.exited,12000),"Private server startup timeout");
    a=proxy(binary,env,root,socket,"external",report.requests,true);
    await a.initialize();
    assert.deepEqual((await a.request("thread/loaded/list")).data,[]);
    const started=await a.request("thread/start",{cwd:path.join(root,"workspace"),model:"fixture-model",modelProvider:"fixture",ephemeral:false});
    const id=started.thread?.id;
    assert(/^[0-9a-f-]{36}$/i.test(id));
    a.setFixtureId(id);
    const first=(await a.request("turn/start",{threadId:id,input:FIXTURE_INPUT})).turn.id;
    await a.waitCompleted(first);
    report.checks.firstSyntheticTurn=true;
    const metadata=await a.request("thread/read",{threadId:id,includeTurns:false});
    assert.equal(metadata.thread?.id,id);
    const rolloutPath=metadata.thread.path;
    assert(typeof rolloutPath==="string"&&path.isAbsolute(rolloutPath)&&file(rolloutPath));
    const relative=path.relative(env.CODEX_HOME,rolloutPath);
    assert(relative&&!relative.startsWith("..")&&!path.isAbsolute(relative),"Fixture rollout outside isolated home");
    json(path.join(bridge,"fixture.json"),{token,binary,socket,env,fixtureId:id,
      serverInstance:crypto.randomUUID(),windowInstance:crypto.randomUUID(),beforeTurnId:first,
      workspace:path.join(root,"workspace"),rolloutPath});
    report.stage="launch_official_host";
    ide=childProcess(code,["--user-data-dir",path.join(root,"user-data"),"--extensions-dir",extensions,
      "--extensionDevelopmentPath="+probeDir,"--extensionTestsPath="+path.join(probeDir,"extension.js"),
      "--new-window","--skip-welcome","--skip-release-notes",path.join(root,"workspace")],
      {...env,CAR_IDE_PROBE_TOKEN:token},root);
    ide.child.stdout.resume();
    const observed=await until(()=>read(path.join(root,"ide-ready.json"))||read(path.join(root,"ide-driver-report.json"))||(ide.exited?{stage:"ide_exited"}:undefined),65000);
    report.driver=observed;
    if (ide.exited) { report.ideExitCode=ide.exitCode; report.ideStderrPresent=Boolean(ide.stderr); report.ideStderrCategory=ide.stderr ? classify(ide.stderr) : "none"; report.ideStderrSignals=["fatal_error","extension_host","sandbox","authentication","cli","crash","permission","error","failed","not found","access denied"].filter(x=>new RegExp(x.replace("_","[-_ ]"),"i").test(ide.stderr)); report.ideStdoutSignals=["fatal_error","extension_host","sandbox","authentication","cli","crash","permission","error","failed","not found","access denied"].filter(x=>new RegExp(x.replace("_","[-_ ]"),"i").test(ide.stdout)); report.ideStderrPreview=redactDiagnostic(ide.stderr); report.ideStdoutPreview=redactDiagnostic(ide.stdout); }
    report.stage="external_turn_gate";
    if(observed?.checks?.officialActivated&&observed?.checks?.initialized&&observed?.checks?.exactEditor&&
        observed?.checks?.exactResponse&&observed?.checks?.exactSubscription&&observed?.checks?.bindingObserved){
      // The actual binding and guarded submission live in the same
      // bridge process. The challenge contains no prompt, thread ID,
      // endpoint or policy override and is accepted once.
      const nonce=crypto.randomUUID();
      json(path.join(root,"binding-challenge.json"),{nonce,mode:"guarded_fixture"});
      const guarded=await until(()=>read(path.join(root,"guarded-submit-result.json")),30000);
      assert(guarded?.nonce===nonce,"Guarded fixture result unavailable");
      report.guardedOutcome=guarded.outcome?.status??"unknown";
      report.guardedReason=guarded.outcome?.reason??null;
      report.requests.push(...guarded.requests);
      report.checks.guardedSubmission=guarded.outcome?.status==="accepted";
      const events=fs.readFileSync(path.join(root,"ide-wire.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
      report.checks.liveBindingChallenge=events.some(e=>e.kind==="binding_check"&&e.nonce===nonce&&e.current);
      assert(report.checks.liveBindingChallenge&&report.checks.guardedSubmission,"Guarded fixture submission not accepted");
      const second=guarded.outcome.turnId;
      json(path.join(root,"expected-external-turn.json"),{turnFingerprint:crypto.createHash("sha256").update(second).digest("hex").slice(0,24)});
      await a.waitCompleted(second);
      const history=await a.request("thread/read",{threadId:id,includeTurns:true});
      report.checks.sameTwoTurnHistory=history.thread?.id===id&&history.thread.turns.map(t=>t.id).join(",")===[first,second].join(",")&&history.thread.turns.every(t=>t.status==="completed");
      assert(report.checks.sameTwoTurnHistory);
      report.driver=await until(()=>read(path.join(root,"ide-driver-report.json")),25000)||observed;
      report.checks.externalCompletionAtOfficialBridge=Boolean(report.driver.checks?.externalCompletionForwarded);
      report.checks.priorBindingFenced=Boolean(report.driver.checks?.priorBindingFenced);
    }
    report.result=report.checks.liveBindingChallenge&&report.checks.guardedSubmission&&report.checks.sameTwoTurnHistory&&
      report.checks.externalCompletionAtOfficialBridge&&report.checks.priorBindingFenced&&report.driver?.stage==="complete"?"PASS":"PARTIAL";
    report.stage="complete";
    // Test driver exits VS Code; wait briefly before scoped cleanup.
    await until(()=>ide.exited,5000);
  }catch(error){report.category=classify(error.message); if(server){report.serverExitCode=server.exitCode;report.serverStderrPresent=Boolean(server.stderr);report.serverStderrPreview=redactDiagnostic(server.stderr);report.serverStdoutPreview=redactDiagnostic(server.stdout);}}
  finally{
    // If the test host failed to exit, target only the process tree this
    // invocation actually created, never the production VS Code instance.
    if(ide&&!ide.exited){
      const kill=path.join(process.env.SystemRoot||process.env.WINDIR,"System32","taskkill.exe");
      report.ideTreeStop=runSync(kill,["/PID",String(ide.child.pid),"/T","/F"],{env:process.env,stdio:"ignore"});
    }
    for(const proc of [ide,a?.proc,server])try{await stop(proc);}catch{report.cleanup="child_exit_unconfirmed";report.result="FAIL";}
    const journal=path.join(root,"ide-wire.jsonl");
    try{
      const events=fs.readFileSync(journal,"utf8").trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
      report.bridge={connected:events.some(e=>e.kind==="connected"),initialized:events.some(e=>e.kind==="response"&&e.method==="initialize"&&e.ok),
        exactResponses:events.filter(e=>e.kind==="response"&&e.exact&&e.ok).map(e=>e.method),
        seenFixtureInList:events.some(e=>e.kind==="response"&&e.exactResult),
        blockedMethods:[...new Set(events.filter(e=>e.kind==="blocked").map(e=>e.method))],
        rejectedResumeFields:[...new Set(events.filter(e=>e.kind==="blocked"&&e.method==="thread/resume").flatMap(e=>e.rejectedFields??[]))],
        rejectedConfigFields:[...new Set(events.filter(e=>e.kind==="blocked"&&e.method==="thread/resume").flatMap(e=>e.rejectedConfigFields??[]))],
        completionCount:events.filter(e=>e.kind==="completion"&&e.exact&&e.status==="completed").length,
        bindingInvalidations:events.filter(e=>e.kind==="binding_invalidated").map(e=>({direction:e.direction,method:e.method}))};
    }catch{}
    report.fixtureModelRequests=model?.state.accepted??0;report.fixtureRejectedRequests=model?.state.rejected??0;
    if(model)try{await model.close();}catch{report.cleanup="model_exit_unconfirmed";report.result="FAIL";}
    if(!report.cleanup)try{removeFixture(root);report.cleanup="complete";}catch{report.cleanup="temporary_files_retained";report.result="FAIL";report.retainedFixtureName=path.basename(root);}
  }
  return report;
}
if(require.main===module){
  if(process.argv.length!==4){console.error("Usage: node scripts/probe-shared-ide.cjs ABSOLUTE_CODE_EXE OFFICIAL_EXTENSION_DIR");process.exitCode=2;}
  else run(process.argv[2],process.argv[3]).then(report=>{console.log(JSON.stringify(report));process.exitCode=report.result==="PASS"&&report.cleanup==="complete"?0:1;}).catch(()=>{console.log('{"result":"FAIL","stage":"fixture_setup"}');process.exitCode=1;});
}
