"use strict";
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.dirname(__dirname);
function journal() {
  try {return fs.readFileSync(path.join(root,"ide-wire.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line));}
  catch {return [];}
}
async function waitFor(fn, timeout=20000) {
  const until=Date.now()+timeout;
  while(Date.now()<until){if(fn())return true;await new Promise(r=>setTimeout(r,200));}
  return false;
}
function exactEditor(id) {
  return vscode.window.tabGroups.all.some(g=>g.tabs.some(tab=>{
    const input=tab.input;
    return input instanceof vscode.TabInputCustom && input.viewType==="chatgpt.conversationEditor" &&
      input.uri.scheme==="openai-codex" && input.uri.authority==="route" && input.uri.path==="/local/"+id;
  }));
}
exports.run=async function(){
  const result={stage:"start",checks:{}};
  try{
    const cfg=JSON.parse(fs.readFileSync(path.join(root,"bridge","fixture.json"),"utf8"));
    const official=vscode.extensions.getExtension("openai.chatgpt");
    result.checks.tokenMatches=cfg.token===process.env.CAR_IDE_PROBE_TOKEN;
    result.checks.workspaceMatches=vscode.workspace.workspaceFolders?.[0]?.uri.fsPath.toLowerCase()===path.join(root,"workspace").toLowerCase();
    result.checks.officialFound=Boolean(official);
    result.checks.officialPathIsolated=Boolean(official?.extensionPath.toLowerCase().startsWith(path.join(root,"extensions").toLowerCase()+path.sep));
    const expected=path.join(root,"bridge","fixture-cli.exe");
    const config=vscode.workspace.getConfiguration("chatgpt");
    const actual=config.get("cliExecutable");
    const global=config.inspect("cliExecutable")?.globalValue;
    const sameFile=value=>{
      if(typeof value!=="string" || !path.isAbsolute(value))return false;
      try{return fs.realpathSync.native(value).toLowerCase()===fs.realpathSync.native(expected).toLowerCase();}
      catch{return false;}
    };
    result.checks.cliOverrideMatches=sameFile(actual);
    result.checks.cliOverrideGlobalMatches=sameFile(global);
    result.checks.cliOverrideStringPresent=typeof actual==="string"&&actual.length>0;
    result.checks.officialAlreadyActive=Boolean(official?.isActive);
    result.checks.workspaceTrusted=vscode.workspace.isTrusted;
    result.checks.productionAutoResumeAbsent=!vscode.extensions.getExtension("me2yhm.codex-auto-resume");
    for(const key of ["tokenMatches","workspaceMatches","officialFound","officialPathIsolated","cliOverrideMatches","productionAutoResumeAbsent"]){
      if(!result.checks[key]) {result.stage="isolation_"+key;throw Error("Fixture isolation precondition failed");}
    }
    result.stage="activate";
    await official.activate();
    result.checks.officialActivated=official.isActive;
    // Activation starts the CLI, but the webview may initialize it lazily.
    // Mount only the known synthetic thread before waiting for initialize.
    result.stage="open_exact_editor";
    const route=vscode.Uri.file("/local/"+cfg.fixtureId).with({scheme:"openai-codex",authority:"route"});
    await vscode.commands.executeCommand("vscode.openWith",route,"chatgpt.conversationEditor");
    result.checks.exactEditor=await waitFor(()=>exactEditor(cfg.fixtureId),8000);
    result.stage="initialize";
    result.checks.initialized=await waitFor(()=>journal().some(row=>row.kind==="response" && row.method==="initialize" && row.ok),20000);
    assert(result.checks.initialized,"Official IDE initialize not observed");
    result.stage="observe_exact_request";
    result.checks.exactResponse=await waitFor(()=>journal().some(row=>row.kind==="response" &&
      ["thread/resume","thread/read","thread/turns/list","thread/subscribe"].includes(row.method) && row.exact && row.ok),12000);
    result.stage="observe_subscription";
    result.checks.exactSubscription=await waitFor(()=>journal().some(row=>row.kind==="response" &&
      ["thread/resume","thread/subscribe"].includes(row.method) && row.exact && row.ok),18000);
    result.stage="observe_binding";
    result.checks.bindingObserved=await waitFor(()=>journal().some(row=>row.kind==="binding_observed"&&row.exact),8000);
    fs.writeFileSync(path.join(root,"ide-ready.json"),JSON.stringify(result));
    if(!result.checks.exactEditor || !result.checks.exactResponse || !result.checks.exactSubscription || !result.checks.bindingObserved)
      throw Error("Exact editor subscription or binding not established");
    result.stage="external_turn_event";
    result.checks.externalCompletionForwarded=await waitFor(()=>{
      let expected;
      try {expected=JSON.parse(fs.readFileSync(path.join(root,"expected-external-turn.json"),"utf8"));}catch{return false;}
      return typeof expected.turnFingerprint==="string" && journal().some(row=>row.kind==="completion" &&
        row.exact && row.status==="completed" && row.turnFingerprint===expected.turnFingerprint);
    },35000);
    result.checks.exactEditorAfter=exactEditor(cfg.fixtureId);
    let expectedTurn;
    try{expectedTurn=JSON.parse(fs.readFileSync(path.join(root,"expected-external-turn.json"),"utf8"));}catch{}
    result.checks.priorBindingFenced=Boolean(expectedTurn&&journal().some(row=>row.kind==="completion" &&
      row.exact&&row.status==="completed"&&row.turnFingerprint===expectedTurn.turnFingerprint&&row.priorBindingFenced));
    assert(result.checks.externalCompletionForwarded && result.checks.exactEditorAfter && result.checks.priorBindingFenced);
    result.stage="complete";
  }catch(e){result.error=e instanceof Error && /^[a-zA-Z /_]{1,100}$/.test(e.message)?e.message:"isolated_test_failed";}
  finally{fs.writeFileSync(path.join(root,"ide-driver-report.json"),JSON.stringify(result));}
};
exports.activate=()=>({});
exports.deactivate=()=>{};
