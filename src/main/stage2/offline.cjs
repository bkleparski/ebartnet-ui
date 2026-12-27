'use strict';
// In-memory substitutes for the isolated build. No config, CLI, shell, account
// or monitoring module is imported. Unimplemented IPC operations stay denied.
const {app, BrowserWindow, Menu, session}=require('electron');
const path=require('node:path');
const {fileURLToPath}=require('node:url');
const root=path.resolve(__dirname,'../../..');
const { tests, preview } = require('./build-mode.cjs');
const mode=tests.DUTY_TEST_MODE;
const settings={get:()=>({windowTheme:'dark',appearance:{style:preview?'signal':'next',mode:'dark',desktopNextIntroduced:true}})};
function report({visible,loading,error}){
  console.log(JSON.stringify({time:new Date().toISOString(),pid:process.pid,visible,loading,error}));
}
function localSession(){
  const local=session.fromPartition('isolated-hud',{cache:false});
  const base=path.join(root,'src/renderer');
  local.webRequest.onBeforeRequest((req,done)=>{
    let ok=false;
    try {
      const file=fileURLToPath(req.url);
      ok=file===path.join(base,'index.html') ||
        (file.startsWith(base+'/') && /\.(js|css|woff2|ttf|otf|svg|png)$/.test(file)) ||
        (file.startsWith(path.join(root,'node_modules/@xterm/')) && /\.(js|css)$/.test(file));
    } catch { /* Deny invalid and non-file URLs. */ }
    done({cancel:!ok});
  });
  local.on('will-download',e=>e.preventDefault());
  return local;
}
const verified=new WeakMap();
function attach(win,trusted,binding,preload,closeDuty,shutdown){
  const wc=win.webContents;
  const check=e=>e.sender===wc && e.senderFrame===wc.mainFrame && trusted(e);
  const handle=(name,fn)=>wc.ipc.handle(name,(e,payload)=>{
    if(!check(e))throw Error('Denied');
    return fn(payload);
  });
  const listen=(name,fn)=>wc.ipc.on(name,(e,payload)=>{if(check(e))fn(payload);});
  const empty=()=>[];
  const noop=()=>{};
  listen('duty:preload-ready',()=>verified.set(win,preload));
  listen('window:align-controls',center=>{
    if(Number.isFinite(center)&&center>=8&&center<=96)
      win.setWindowButtonPosition({x:12,y:Math.max(0,Math.round(center*wc.getZoomFactor()-7))});
  });
  listen('app:request-quit',()=>win.close());
  handle('app:get-version',()=>require('../../../package.json').build.mac.bundleVersion + ' · test');
  handle('settings:get',settings.get);
  handle('settings:update',settings.get);
  handle('themes:list-custom',empty);
  handle('monitoring:start',noop);
  handle('subscription-usage:installed',()=>['codex','agy','claude','opencode','grok']);
  handle('subscription-usage:read',()=>null);
  handle('herdr-sessions:list',()=>({agents:[]}));
  handle('files:list',()=>({status:'ok',cwd:'/demo',entries:[]}));
  handle('workspace-projects:default-location',()=>({directory:'/demo'}));
  handle('workspace-projects:inspect',({root})=>({root,name:root.split('/').pop()}));
  handle('workspace-projects:create',({name})=>({name,root:'/demo/'+name}));
  handle('windows-tasks:list',empty);
  handle('windows-tasks:listTargets',()=>[{name:'Windows',state:'offline'}]);
  handle('terminal:start',({sessionId})=>{
    wc.send('terminal:data',{sessionId,data:'~/demo  ❯  status\r\n\r\n  Terminal testowy · offline\r\n\r\n~/demo  ❯  '});
  });
  listen('terminal:close',({sessionId})=>wc.send('terminal:exit',{sessionId,exitCode:0}));
  const browsers=new Map();
  const notify=workspace=>wc.send('workspace-tools:event',{type:'browser',workspace,value:browsers.get(workspace)});
  const tool=(name,fn)=>handle('workspace-tools:'+name,fn);
  tool('select',({workspace,ids})=>binding.select(workspace,ids));
  for(const name of ['providers-list','providers-settings','browser-addons-list'])tool(name,empty);
  for(const name of ['panel-shortcuts','chat-close','openbot-focus','t3-focus','t3-layout','browser-layout'])tool(name,noop);
  tool('openbot-layout',({bounds})=>{if(bounds)wc.send('offline:openbot');});
  tool('browser-profile-id',()=>null);
  tool('browser-open',({workspace})=>{
    browsers.set(workspace,{tabs:[''],active:0,url:'',titles:[]});notify(workspace);
  });
  tool('browser-close',({workspace})=>{browsers.delete(workspace);});
  tool('browser-action',({workspace,action,url})=>{
    const b=browsers.get(workspace);
    if(action==='tab-new')b.active=b.tabs.push('')-1;
    else if(action==='tab-select')b.active=Number(url);
    else if(action==='tab-close'){b.tabs.splice(Number(url),1);b.active=Math.max(0,b.tabs.length-1);}
    else throw Error('Offline');
    notify(workspace);
  });
  if(mode)wc.on('console-message',e=>{
    if(e.level==='error'){console.error('HUD error',e.sourceId.split('/').pop(),e.lineNumber,e.message.slice(0,200));app.exit(1);}
  });
  let closing=false;
  win.on('close',e=>{
    e.preventDefault();
    if(closing)return;
    closing=true;
    closeDuty().then(()=>shutdown.finish()).then(code=>{
      if(code)process.exitCode=code;
      if(!win.isDestroyed())win.destroy();
    });
  });
  const key=(label,accelerator,action)=>({label,accelerator,click:()=>wc.send('duty:shortcut',action)});
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'eBartNet',submenu:[{role:'quit'}]},
    {label:'Widok',submenu:[key('Zmień jasny / ciemny',undefined,'theme'),
      ...(preview ? require('./preview.cjs').items(win) : []),
      key('Scanlines','Cmd+Shift+L','scanlines')]},
    {label:'Dodaj',submenu:require('./workspace-add-shortcuts.cjs').workspaceAddItems(action => wc.send('duty:shortcut', action))},
    {role:'windowMenu'}
  ]));
}
function start(createWindow,shutdown){
  app.enableSandbox();
  app.setName(preview ? 'eBartNet Signal RC' : 'eBartNet · IPC 0514');
  if(preview)require('./preview.cjs').prepare();
  async function open(){
    await app.whenReady();
    if (mode === 'keys') require('eb-macos-quit-hold')();
    const win=createWindow();
    await new Promise(resolve=>win.once('show',resolve));
    const preload=verified.get(win);
    if(preload!==path.join(root,'src/preload.js'))throw Error('Unexpected preload');
    const loaded=Object.keys(require.cache).filter(p=>p.startsWith(path.join(root,'src/'))).map(p=>path.relative(root,p));
    if(loaded.some(p=>p!=='src/main.js'&&!p.startsWith('src/main/stage2/')))throw Error('Unexpected live service');
    console.log(JSON.stringify({pid:process.pid,windows:BrowserWindow.getAllWindows().length,visible:win.isVisible(),
      main:'src/main.js',factory:createWindow.name,preload:path.relative(root,preload),loaded}));
    return win;
  }
  if(['combined','keys','ui','cutoff','shutdown','cleanup'].includes(mode))return require('../../../evidence/combined.cjs').run(open);
  if(mode || !preview)throw Error('Invalid test mode');
  app.on('window-all-closed',()=>shutdown.finish().then(code=>app.exit(code || process.exitCode || 0)));
  open().catch(()=>app.exit(1));
}
module.exports={start,attach,settings,localSession,report};
