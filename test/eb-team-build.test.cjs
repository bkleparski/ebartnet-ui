'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync,spawnSync}=require('node:child_process');
const {buildChanges,listJobs,diffJob,applyJob}=require('../resources/bin/eb-team-build.cjs');

const approval=JSON.stringify({approved:true,summary:'OK'});
const edit=file=>JSON.stringify({edits:[{path:file,before:'red',after:'green'}]});
const tasks=['A.txt','B.txt'].map(task=>({task,provider:'auto'}));
const argv=[process.execPath,'-e',[
  "const fs=require('node:fs');",
  "if(fs.existsSync('.git')||['A.txt','B.txt'].some(f=>fs.readFileSync(f,'utf8')!=='green'))process.exit(1);"
].join('')];
function fixture(t) {
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'eb team git ')));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('init','-q');
  git('config','user.name','Test');
  git('config','user.email','test@example.invalid');
  for(const name of ['A.txt','B.txt'])fs.writeFileSync(path.join(cwd,name),'red');
  git('add','--','A.txt','B.txt');
  git('commit','-qm','base');
  const deps={
    availableProviders:()=>['agy','claude','codex'],
    runWorker:async({provider})=>provider==='codex'?approval:edit(provider==='agy'?'A.txt':'B.txt')
  };
  const submit=(opts={},overrides={})=>buildChanges({cwd,tasks,argv,...opts},{...deps,...overrides});
  return {cwd,git,submit};
}
test('planner, parallel isolated workers, full diff, real checks and explicit integration',{timeout:30000},async t=>{
  const {cwd,git,submit}=fixture(t);
  const seen=new Set();
  const base=git('rev-parse','HEAD');
  const log=[];
  const row=await submit({goal:'change both',tasks:undefined,progress:s=>log.push(s)},{
    runWorker:async({provider,cwd:dir,structured,task})=>{
      assert.equal(structured,true);
      assert.notEqual(cwd,dir);
      if(task.includes('Rozdziel cel'))return '{"tasks":["first","second"]}';
      if(provider==='codex'){
        for(const file of ['A.txt','B.txt'])assert.ok(task.includes('diff --git a/'+file));
        return approval;
      }
      seen.add(dir);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(seen.size,2);
      return edit(provider==='agy'?'A.txt':'B.txt');
    }
  });
  assert.equal(row.status,'ready');
  assert.equal(log.length,7);
  assert.deepEqual(row.files,['A.txt','B.txt']);
  assert.equal(listJobs(cwd)[0].commit,row.commit);
  assert.equal(git('rev-parse','HEAD'),base);
  assert.equal(git('status','--porcelain'),'');
  assert.match(diffJob(cwd,row.id),/\+green/);
  assert.equal(git('worktree','list').split('\n').length,1);
  assert.equal(applyJob(cwd,row.id).status,'applied');
  assert.equal(git('rev-parse','HEAD'),row.commit);
  assert.equal(git('show','HEAD:A.txt'),'green');
  assert.throws(()=>applyJob(cwd,row.id),/już/);
});
test('failed review, file collision, failed test and cancellation never create a branch',async t=>{
  const {cwd,git,submit}=fixture(t);
  await assert.rejects(submit({},{
    runWorker:async({provider})=>provider==='codex'?'{"approved":false,"summary":"regresja"}':edit(provider==='agy'?'A.txt':'B.txt'),
    runCheck:()=>assert.fail('must not test')
  }),/regresja/);
  await assert.rejects(submit({},{runWorker:async()=>edit('A.txt')}),/Konflikt/);
  await assert.rejects(submit({argv:[process.execPath,'-e','process.exit(4)']}),/kod 4/);
  const ctrl=new AbortController();
  await assert.rejects(submit({signal:ctrl.signal},{runWorker:async()=>{ctrl.abort();}}),/abort/i);
  assert.equal(git('branch','--list','eb-team/*'),'');
  assert.equal(git('worktree','list').split('\n').length,1);
  assert.equal(git('status','--porcelain'),'');
  assert.equal(listJobs(cwd).filter(r=>r.status==='failed').length,3);
  assert.equal(listJobs(cwd).filter(r=>r.status==='cancelled').length,1);
});
test('rejects dirty checkout, changed base, invalid ID and missing independent reviewer',async t=>{
  const {cwd,git,submit}=fixture(t);
  await assert.rejects(submit({},{availableProviders:()=>['agy']}),/dwóch/);
  await assert.rejects(submit({argv:[]}),/polecenie/);
  const row=await submit();
  fs.writeFileSync(path.join(cwd,'A.txt'),'local');
  await assert.rejects(submit(),/lokalne/);
  assert.throws(()=>applyJob(cwd,row.id),/lokalne/);
  assert.throws(()=>diffJob(cwd,'../'),/identyfikator/);
  git('commit','-qam','local');
  assert.throws(()=>applyJob(cwd,row.id),/bazę/);
  assert.equal(git('show','HEAD:A.txt'),'local');
});
test('macOS tests cannot modify the original project',{skip:process.platform!=='darwin'},async t=>{
  const {cwd,submit}=fixture(t);
  const dest=path.join(cwd,'outside');
  await assert.rejects(submit({argv:[process.execPath,'-e',"require('node:fs').writeFileSync(process.argv[1],'fail')",dest]}),/Testy/);
  assert.equal(fs.existsSync(dest),false);
});
test('MCP edits are opt-in and callers cannot supply the check command',()=>{
  const entry=path.resolve(__dirname,'../resources/bin/eb-team.cjs');
  const send=(...args)=>{
    const input=[{id:1,method:'tools/list'},{id:2,method:'tools/call',params:{name:'delegate_changes',arguments:{tasks,argv:['unexpected']}}}].map(m=>JSON.stringify(m)+'\n').join('');
    const p=spawnSync(process.execPath,[entry,'--mcp',...args],{encoding:'utf8',input,timeout:5000});
    assert.equal(p.status,0,p.stderr);
    return p.stdout.trim().split('\n').map(s=>JSON.parse(s));
  };
  assert.deepEqual(send()[0].result.tools.map(t=>t.name),['delegate_task']);
  const [list,rejected]=send('npm','test');
  assert.deepEqual(list.result.tools.map(t=>t.name),['delegate_task','delegate_changes']);
  assert.equal(rejected.result.isError,true);
});
