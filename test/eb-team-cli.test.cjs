'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {spawn,spawnSync}=require('node:child_process');
const readline=require('node:readline');

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'eb team-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bin=path.resolve(__dirname,'../resources/bin');
  for(const name of ['eb-team.cjs','eb-team-batch.cjs','eb-team','eb-delegate']){
    fs.copyFileSync(path.join(bin,name),path.join(dir,name));
  }
  fs.writeFileSync(path.join(dir,'eb-team-worker.cjs'),[
    "exports.availableProviders=()=>['agy','claude','codex'];",
    "exports.runWorker=async({provider,task,cwd,signal})=>{",
    "if(cwd!==process.cwd())throw Error('wrong cwd');",
    "if(task==='hold')return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted'))));",
    "return provider+' '+(task.includes('UNTRUSTED DATA')?'review':task)+'\\x1b[31m';};"
  ].join('\n'));
  return dir;
}

test('eb-team run invokes two analysts and an independent reviewer, CLI respects explicit providers', {skip:process.platform==='win32'},t=>{
  const dir=fixture(t);
  const run=(cmd,...args)=>spawnSync(path.join(dir,cmd),args,{cwd:dir,encoding:'utf8',timeout:8000,env:{PATH:process.env.PATH}});
  const r=run('eb-team','run','Tekst $(echo TEST) ; "x"');
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/agy .*Tekst \$\(echo TEST\)/);
  assert.match(r.stdout,/claude .*ryzyka/);
  assert.match(r.stdout,/codex review/);
  assert.equal(r.stdout.includes('\x1b'),false);
  assert.equal(r.stderr.includes('Tekst'),false);
  const single=run('eb-delegate','claude','przegląd');
  assert.equal(single.status,0,single.stderr);
  assert.match(single.stdout,/claude przegląd/);
  assert.equal(run('eb-team','run','  ').status,1);
});

test('MCP returns results, progress and errors, honours cancellation and keeps working', {timeout:8000},async t=>{
  const dir=fixture(t);
  const proc=spawn(process.execPath,['eb-team.cjs','--mcp'],{cwd:dir});
  t.after(()=>proc.kill());
  const lines=readline.createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  const send=(id,method,params)=>proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  const read=async()=>JSON.parse((await lines.next()).value);
  send(1,'initialize',{protocolVersion:'2025-06-18'});
  assert.equal((await read()).result.protocolVersion,'2025-06-18');
  send(2,'tools/list');
  assert.equal((await read()).result.tools[0].name,'delegate_task');
  const call=(id,task,token)=>send(id,'tools/call',{name:'delegate_task',arguments:{tasks:[{provider:'auto',task}],review:true},_meta:{progressToken:token}});
  call(3,'',undefined);
  assert.equal((await read()).result.isError,true);
  call(4,'hold',77);
  assert.equal((await read()).params.progressToken,77);
  send(undefined,'notifications/cancelled',{requestId:4});
  send(5,'ping');
  let reply;
  do {reply=await read();} while(reply.method==='notifications/progress');
  assert.equal(reply.id,5);
  call(6,'review me',0);
  do {reply=await read();} while(reply.method==='notifications/progress');
  assert.equal(reply.id,6);
  assert.match(reply.result.content[0].text,/agy review me/);
  assert.match(reply.result.content[0].text,/claude review/);
  proc.stdin.end();
});

test('code forwards the selected test argv only to the session MCP and restricts coordinator writes',{skip:process.platform==='win32'},t=>{
  const dir=fixture(t);
  const mock=path.join(dir,'codex');
  fs.writeFileSync(mock,'#!/usr/bin/env python3\nimport json,sys,os\nprint(json.dumps([sys.argv[1:],os.getenv("EB_TEAM_SESSION")]))\n',{mode:0o755});
  const env={PATH:dir+path.delimiter+process.env.PATH,HOME:dir,TMUX_PANE:'%1'};
  const run=(...args)=>spawnSync(path.join(dir,'eb-team'),args,{cwd:dir,encoding:'utf8',timeout:8000,env});
  assert.equal(run('code').status,1);
  const r=run('code','--','npm','test','--','name with spaces');
  assert.equal(r.status,0,r.stderr);
  const [args,marker]=JSON.parse(r.stdout);
  assert.equal(marker,'1');
  assert.equal(args[args.indexOf('--sandbox')+1],'read-only');
  const spec=args.find(a=>a.startsWith('mcp_servers.eb_team.args='));
  assert.deepEqual(JSON.parse(spec.slice(spec.indexOf('=')+1)).slice(1),['--mcp','npm','test','--','name with spaces']);
  assert.ok(!args.includes('test'));
  env.EB_TEAM_SESSION='1';
  assert.match(run('apply','123456abcdef').stderr,/osobny terminal/);
});

test('MCP returns a checked branch and does not apply or expose the test command to the model',{timeout:8000},async t=>{
  const dir=fixture(t);
  fs.writeFileSync(path.join(dir,'eb-team-build.cjs'),[
    'exports.buildChanges=async({tasks,argv,progress})=>{',
    'if(tasks[0].task!=="fix"||argv.join(" ")!=="npm test")throw Error("bad args");',
    'progress("testy");',
    'return {id:"123456abcdef",reviewer:"codex",commit:"abc123",files:["one.txt"],summary:"OK"};',
    '};'
  ].join('\n'));
  const child=spawn(process.execPath,['eb-team.cjs','--mcp','npm','test'],{cwd:dir});
  t.after(()=>child.kill());
  const lines=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify({id:9,method:'tools/call',params:{name:'delegate_changes',arguments:{
    tasks:[{task:'fix',provider:'auto'}]},_meta:{progressToken:42}}})+'\n');
  assert.equal(JSON.parse((await lines.next()).value).params.message,'testy');
  const text=JSON.parse((await lines.next()).value).result.content[0].text;
  assert.match(text,/eb-team diff 123456abcdef/);
  assert.doesNotMatch(text,/npm test/);
  child.stdin.end();
});
