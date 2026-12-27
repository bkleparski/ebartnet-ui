'use strict';

const { tests } = require('./build-mode.cjs');
// Keep chat available to its integration suites while hidden in the desktop UI.
const workspaceChatVisible = tests.EDEX_WORKSPACE_TOOLS_TEST === '1' || tests.EDEX_WORKSPACES_TEST === '1';

// One application menu handles both the HUD and every embedded view. Never
// install a key listener or a preload in the isolated duty form.
function workspaceAddItems(run, showChat = workspaceChatVisible) {
  return [
    ['Nowy terminal', 'terminal'], ['Nowa przeglądarka', 'browser'], ['T3 Code', 't3'],
    ['OpenBot', 'openbot'], ['Dyżur', 'duty'], ['Zadania Windows', 'windows'], ['Nowy czat', 'chat']
  ].flatMap(([label, action], index) => {
    // Keep chat last so hiding it leaves a contiguous range of shortcuts.
    if (action === 'chat' && !showChat) return [];
    return [{
      label: label + '    ⌥⌘' + (index + 1),
      click: (_item, owner) => run(action, owner)
    }];
  });
}

module.exports = { workspaceAddItems, workspaceChatVisible };
