const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {spawn,spawnSync} = require("node:child_process");
const compiler = process.platform === "win32" && process.env.SystemRoot ?
  path.join(process.env.SystemRoot,"Microsoft.NET","Framework64","v4.0.30319","csc.exe") : "";
test("native Windows fixture launcher forwards a small request and reply before stdin EOF",
  {skip: !compiler || !fsSync.existsSync(compiler) ? "Windows .NET Framework compiler unavailable" : false, timeout:15000},
  async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(),"car-launcher-wire-"));
    const token = crypto.randomBytes(24).toString("hex");
    const exe = path.join(root,"fixture-cli.exe");
    let child, exited = false;
    t.after(async () => {
      if(child && !exited){child.stdin.end();child.kill();}
      await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
    });
    const build = spawnSync(compiler,["/nologo","/target:exe","/out:"+exe,path.resolve(__dirname,"../scripts/probe-ide-launcher.cs")],
      {windowsHide:true,encoding:"utf8",timeout:10000});
    assert.equal(build.status,0,"Fixture launcher compilation failed");
    await fs.writeFile(path.join(root,"token.txt"),token);
    await fs.writeFile(path.join(root,"node-path.txt"),process.execPath);
    await fs.writeFile(path.join(root,"probe-ide-bridge.cjs"),
      'process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>process.stdout.write("echo:"+chunk));');
    const args=["-c","features.code_mode_host=true","-c","features.windows_sandbox_service=true","app-server","--analytics-default-enabled"];
    child=spawn(exe,args,{windowsHide:true,env:{...process.env,CAR_IDE_PROBE_TOKEN:token},stdio:["pipe","pipe","pipe"]});
    child.stderr.resume();child.stdin.on("error",()=>{});
    const exit=new Promise(resolve=>child.once("exit",code=>{exited=true;resolve(code);}));
    let buffer="",timer;
    const reply = new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(Error("Small pipe request did not arrive before EOF")),3000);
      child.stdout.on("data",chunk=>{buffer+=chunk;if(buffer.includes("echo:tiny-request\n")){clearTimeout(timer);resolve();}});
      child.once("error",reject);
    });
    try {child.stdin.write("tiny-request\n");await reply;assert(!child.stdin.writableEnded);}
    finally {clearTimeout(timer);child.stdin.end();}
    let endTimer;
    const code=await Promise.race([exit,new Promise(resolve=>{endTimer=setTimeout(()=>resolve(null),3000);})]);
    clearTimeout(endTimer);
    assert.equal(code,0);
  });
