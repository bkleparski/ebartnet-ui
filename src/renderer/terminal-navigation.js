/* global module, window, document, URL, ResizeObserver, MutationObserver, requestAnimationFrame, performance */
'use strict';

(() => {
  function destination(uri, external) {
    try {
      const url = new URL(uri);
      if (!['http:', 'https:'].includes(url.protocol)) return '';
      return url.origin + ' · ' + (external ? 'przeglądarka systemowa' : 'przeglądarka projektu');
    } catch { return ''; }
  }

  function overflow(strip) {
    const bounds = strip.getBoundingClientRect();
    const counts = { left: 0, right: 0 };
    if (!bounds.width) return counts;
    for (const item of strip.children) {
      const rect = item.getBoundingClientRect();
      if (!rect.width) continue;
      if (rect.left < bounds.left - 1) counts.left++;
      if (rect.right > bounds.right + 1) counts.right++;
    }
    return counts;
  }

  // xterm automatically follows new output when a match was at the bottom.
  // A marker tracks the matched line even when scrollback drops earlier rows.
  let stop, heldTerminal;
  function releaseSearch() {
    stop?.();
    stop = null;
    heldTerminal = null;
  }
  function holdSearch(term) {
    releaseSearch();
    const buffer = term.buffer.active;
    const match = term.getSelectionPosition()?.start;
    if (!match || buffer.type !== 'normal') return;
    const marker = term.registerMarker(match.y - buffer.baseY - buffer.cursorY);
    if (!marker) return;
    const offset = match.y - buffer.viewportY;
    const parsed = term.onWriteParsed(() => {
      if (marker.isDisposed || term.buffer.active.type !== 'normal') return releaseSearch();
      const top = Math.max(0, marker.line - offset);
      if (term.buffer.active.viewportY !== top) term.scrollToLine(top);
    });
    heldTerminal = term;
    const target = term.element;
    function onKey(event) {
      if (!['Meta', 'Control', 'Alt', 'Shift'].includes(event.key) &&
          !(event.metaKey && event.key.toLowerCase() === 'c')) releaseSearch();
    }
    target.addEventListener('wheel', releaseSearch, { passive: true });
    target.addEventListener('pointerdown', releaseSearch);
    target.addEventListener('keydown', onKey);
    stop = () => {
      parsed.dispose();
      marker.dispose();
      target.removeEventListener('wheel', releaseSearch);
      target.removeEventListener('pointerdown', releaseSearch);
      target.removeEventListener('keydown', onKey);
    };
  }

  async function jump(tabs, session, showTerminal) {
    if (tabs.switching || tabs.getSession(session.id) !== session || session.closing) return false;
    const owner = tabs.library.state.workspaces.find(w => tabs.workspaceSessions(w.id).includes(session));
    if (!owner) return false;
    if (owner.id !== tabs.library.state.activeId && !await tabs.changeWorkspace(owner.id)) return false;
    if (tabs.sessions.get(session.id) !== session || session.closing) return false;
    showTerminal();
    tabs.switchSession(session.id);
    return true;
  }

  if (typeof module !== 'undefined') module.exports = { destination, overflow, holdSearch, releaseSearch, jump };
  if (typeof window === 'undefined' || !window.tabsApi) return;
  const tabs = window.tabsApi;
  const byId = id => document.getElementById(id);
  const strips = [byId('ttyTabs'), byId('workspaceTabs')];
  const buttons = [byId('hiddenLeft'), byId('hiddenRight')];
  function updateCounts() {
    const counts = strips.map(overflow);
    const left = counts[0].left + counts[1].left;
    const right = counts[0].right + counts[1].right;
    buttons.forEach((button, i) => {
      const count = i ? right : left;
      button.hidden = !(left || right);
      button.disabled = !count;
      button.textContent = i ? count + ' ›' : '‹ ' + count;
      button.title = (i ? 'Karty po prawej: ' : 'Karty po lewej: ') + count;
      button.setAttribute('aria-label', button.title);
    });
  }
  buttons.forEach((button, i) => {
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', () => {
      const strip = strips.find(node => overflow(node)[i ? 'right' : 'left']);
      if (strip) strip.scrollBy({ left: (i ? 1 : -1) * Math.max(1, strip.clientWidth * 0.85) });
    });
  });
  let frame;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = null; updateCounts(); });
  }
  const resizer = new ResizeObserver(schedule);
  const changes = new MutationObserver(schedule);
  for (const strip of strips) {
    resizer.observe(strip);
    changes.observe(strip, { childList: true, subtree: true, characterData: true, attributes: true });
    strip.addEventListener('scroll', schedule, { passive: true });
  }
  document.fonts.ready.then(schedule);

  const tip = byId('linkDestination');
  let hovered = '';
  function leave() { hovered = ''; tip.hidden = true; }
  function showDestination(altKey) {
    const caps = window.edexCapabilities;
    const inside = caps?.platform === 'darwin' && caps.nativeDialogs ? altKey : !altKey;
    const text = destination(hovered, !(window.workbenchUi && (inside || !window.terminalApi?.openLink)));
    tip.hidden = !text;
    tip.textContent = text;
  }
  function hover(event, uri) {
    hovered = uri;
    showDestination(event.altKey);
    tip.style.left = Math.max(6, Math.min(event.clientX, window.innerWidth - tip.offsetWidth - 8)) + 'px';
    tip.style.top = (event.clientY > tip.offsetHeight + 20
      ? event.clientY - tip.offsetHeight - 10 : event.clientY + 16) + 'px';
  }
  for (const type of ['keydown', 'keyup']) window.addEventListener(type, event => {
    if (hovered && event.key === 'Alt') showDestination(event.altKey);
    if (event.key === 'Escape') leave();
  });
  window.addEventListener('blur', leave);
  document.addEventListener('pointerover', event => {
    const link = event.target.closest('a.chat-link');
    if (link) hover(event, link.href);
  });
  document.addEventListener('pointerout', event => {
    if (event.target.closest('a.chat-link')) leave();
  });

  const notices = byId('finishedCommands');
  const pending = new Map();
  function dismiss(session) {
    pending.get(session)?.remove();
    pending.delete(session);
  }
  function completed(session, name) {
    if (tabs.getSession(session.id) !== session || session.closing) return;
    if (tabs.activeSession() === session && !byId('terminalSessions').hidden && document.hasFocus()) return;
    if (pending.has(session) && performance.now() - session.lastNotice < 1800 && ['test', 'build'].includes(name)) return;
    session.lastNotice = performance.now();
    dismiss(session);
    const row = document.createElement('div');
    const button = document.createElement('button');
    const close = document.createElement('button');
    const owner = tabs.library.state.workspaces.find(w => tabs.workspaceSessions(w.id).includes(session));
    if (!owner) return;
    button.type = close.type = 'button';
    button.textContent = '↗ ' + (name || 'Polecenie') + ' · ' + owner.name + ' / '
      + (tabs.workspaceSessionName(owner.id, session) || session.id);
    button.title = 'Zakończono. Przejdź do terminala';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        if (await jump(tabs, session, () => window.workbenchUi?.showTerminal())) dismiss(session);
      } catch {
        button.textContent = 'Nie udało się przejść do terminala. Ponów';
      } finally { button.disabled = false; }
    });
    close.textContent = '×';
    close.setAttribute('aria-label', 'Ukryj powiadomienie');
    close.addEventListener('click', () => dismiss(session));
    row.append(button, close);
    pending.set(session, row);
    notices.prepend(row);
  }
  tabs.onDisposeSession(session => {
    dismiss(session);
    if (session.terminal === heldTerminal) releaseSearch();
  });
  tabs.onChange(() => {
    leave();
    if (!byId('terminalSessions').hidden) dismiss(tabs.activeSession());
  });
  window.terminalNavigation = { links: { hover, leave }, completed, dismiss, holdSearch, releaseSearch };
})();
