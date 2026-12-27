'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {workspaceAddItems} = require('../src/main/stage2/workspace-add-shortcuts.cjs');
const {installApplicationMenu} = require('../src/main/app-menu');
const actions = ['terminal','browser','t3','openbot','duty','windows','chat'];

test('the + menu matches native commands, with T3 third and chat last', () => {
  const html = require('node:fs').readFileSync(require.resolve('../src/renderer/index.html'), 'utf8');
  const menu = html.split('id="workspaceAddMenu"')[1].split('</div>')[0];
  const ids = [...menu.matchAll(/<button [^>]*id="workspaceAdd([A-Za-z0-9]+)"/g)].map(m=>m[1].toLowerCase());
  assert.deepEqual(ids,actions);
});

test('each add command targets its owning window exactly once', () => {
  const calls = [], owner = {};
  const items = workspaceAddItems((...args) => calls.push(args), true);
  assert.equal(items.length,7);
  for (const [index,item] of items.entries()) {
    assert.ok(item.label.endsWith('⌥⌘'+(index+1)));
    item.click(item,owner);
    assert.deepEqual(calls.splice(0),[[actions[index],owner]]);
  }
});

test('Mac menu keeps six shortcuts contiguous while chat is hidden', {skip:process.platform!=='darwin'}, () => {
  let menu;
  installApplicationMenu({Menu:{buildFromTemplate:t=>t,setApplicationMenu:t=>{menu=t;}}},
    {onQuit(){},onCloseTerminal(){},onWorkspaceAdd(){}});
  const entries = menu.find(m=>m.label==='Dodaj').submenu;
  assert.deepEqual(entries.map(e=>e.label.split('    ')[0]),
    ['Nowy terminal','Nowa przeglądarka','T3 Code','OpenBot','Dyżur','Zadania Windows']);
  assert.deepEqual(entries.map(e=>e.label.slice(-3)), ['⌥⌘1','⌥⌘2','⌥⌘3','⌥⌘4','⌥⌘5','⌥⌘6']);
  assert.ok(menu.flatMap(m=>m.submenu).every(e=>!/^Cmd\+Alt\+[1-6]$/.test(e.accelerator)));
});

test('Mac HUD rejects overlapping rebindings while keeping plain Cmd+digits available', () => {
  const script = require('node:fs').readFileSync(require.resolve('../src/renderer/actions.js'), 'utf8');
  const window = {edexCapabilities:{platform:'darwin'},workspaceToolsApi:{onShortcut(){}}};
  require('node:vm').runInNewContext(script,{window,primaryModifier:e=>e.metaKey,secondaryPlatformModifier:e=>e.ctrlKey});
  const api=window.actionsApi;
  api.register({id:'local',title:'local',run(){}});
  for (let n=1;n<=6;n++) {
    api.setKeys('local',['Mod+Digit'+n]);
    assert.throws(()=>api.setKeys('local',['Alt+Mod+Digit'+n]),/zarezerwowany/);
    assert.equal(api.getKeys('local')[0],'Mod+Digit'+n);
  }
});
