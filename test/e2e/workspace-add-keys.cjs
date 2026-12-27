'use strict';

const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');

// Called only by the pinned loopback fixture in evidence/combined.cjs.
async function run(win, until) {
  const hud = win.webContents;
  const js = code => hud.executeJavaScript(code);
  const names = ['Terminal','Browser','T3','OpenBot','Duty','Windows'];
  const send = require('../add-keys.node');
  const press = (wc, n, extra = 0) => {
    assert.ok(!wc.isDestroyed());
    send(win.getNativeWindowHandle(), n, extra);
  };
  const sample = () => js('window.addEvents.splice(0)');
  const states = [
    'tabsApi.sessions.size', '!workspaceBrowser.hidden',
    '!workspaceT3.hidden', '!workspaceOpenBot.hidden', '!workspaceDuty.hidden', 'windowsTasksDialog.open'
  ];
  await until(() => js('!!window.workbenchUi && !!tabsApi.sessions.size'), 'HUD');
  win.setContentSize(1280,820);
  hud.setBackgroundThrottling(false);
  await js("window.addEvents=[];workspaceAddMenu.addEventListener('click',e=>addEvents.push(e.target.closest('button').id),true);workspaceAdd.click()");
  const hints = await js("Array.from(workspaceAddMenu.querySelectorAll('button:not([hidden])'),b=>[b.id,b.getAttribute('aria-keyshortcuts'),getComputedStyle(b,'::after').content,b.scrollWidth<=b.clientWidth+1])");
  assert.equal(hints.length, names.length);
  assert.ok(await js("workspaceAddChat.hidden && workspaceAddMenu.lastElementChild === workspaceAddChat"));
  for (const [i,name] of names.entries()) {
    assert.deepEqual(hints[i],['workspaceAdd'+name,'Alt+Meta+'+(i+1),'"⌥⌘'+(i+1)+'"',true]);
  }
  await js('workspaceAdd.click()');
  console.log('PASS menu 6 labels and accessible shortcuts');
  for (const source of ['terminal','duty']) {
    let original;
    for (const [index,name] of names.entries()) {
      let target = hud;
      if (source==='terminal') {
        hud.focus();
        await js('workbenchUi.showTerminal();tabsApi.activeSession().terminal.focus()');
        await until(()=>js("document.activeElement.matches('.xterm-helper-textarea')"),'terminal input focus');
      } else {
        await js('workbenchUi.showDuty()');
        const view=await until(()=>win.contentView.children.find(v=>v.getVisible()),'attached duty');
        target=view.webContents;
        if(!original)original=target;
        assert.equal(target,original);
        await until(()=>!target.isLoading() && target.getTitle()==='Sign in','fixture');
        target.focus();
        const field=index%2?'user':'pass';
        assert.ok(await target.executeJavaScript("document.forms[0].elements."+field+".focus();document.activeElement.name==='"+field+"'"));
      }
      const n=index+1;
      const before=await js(states[0]);
      assert.deepEqual(await sample(),[]);
      if(n===1){
        assert.ok(await js('workspaceAddChat.hidden && !workspaceAddChat.dataset.shortcut'));
        assert.equal(await js('workspaceChat.hidden'),true);
        for(const m of [5,4,3,2,1]){press(target,2,m);await delay(300);assert.deepEqual(await sample(),[], 'modifier case '+m);}
        await delay(120);
        assert.deepEqual(await sample(),[]);
      }
      press(target,n,index===1?6:0);
      press(target,n,5);
      await until(()=>js('window.addEvents.length>0'),source+' '+name);
      await delay(210);
      assert.deepEqual(await sample(),['workspaceAdd'+name]);
      assert.equal(await js(states[0]),before+Number(n===1));
      if(n!==1)assert.equal(await js(states[index]),true,source+' '+name);
      if(name==='Duty'){
        press(target,n);
        await delay(140);
        assert.deepEqual(await sample(),['workspaceAddDuty']);
        assert.equal(await js("document.querySelectorAll('#workspaceTabs [data-kind=duty]').length"),1);
      }
      if(name==='Windows'){
        press(hud,1);
        await delay(110);
        assert.deepEqual(await sample(),[]);
        assert.equal(await js('windowsTasksDialog.open'),true);
        await js('wtClose.click()');
        if(source==='duty'){
          await until(()=>win.contentView.children.some(v=>v.webContents===target && v.getVisible()),'restored duty view');
          await js("document.querySelector('[data-key=duty] .workspace-tab-close').click()");
          await until(()=>target.isDestroyed(),'destroyed duty after shortcut tests');
        }
      }
      console.log('PASS',source,n,name,'single action');
    }
  }
  console.log('PASS 12/12 add shortcuts');
}

module.exports={run};
