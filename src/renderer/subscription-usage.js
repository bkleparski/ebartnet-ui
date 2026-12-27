/* global document, window, module */
'use strict';

(() => {
  const PROVIDERS = Object.freeze({ codex: 'Codex', agy: 'Antigravity', claude: 'Claude', opencode: 'OpenCode Go', grok: 'Grok' });
  const CLI_ONLY = Object.freeze({
    gemini: 'Gemini', pi: 'Pi', aider: 'Aider', 'cursor-agent': 'Cursor', copilot: 'Copilot',
    kimi: 'Kimi', qwen: 'Qwen', goose: 'Goose', amp: 'Amp'
  });
  const names = { ...PROVIDERS, ...CLI_ONLY };
  const preference = 'ebartnet.hiddenUsageProviders.v1';
  function validIds(list) {
    return new Set(Array.isArray(list) ? list.filter(id => typeof id === 'string' && Object.hasOwn(names, id)) : []);
  }

  const ACCOUNT_MESSAGES = Object.freeze({
    unconfigured: 'Nie skonfigurowano klucza OpenCode Go.',
    'invalid-key': 'OpenCode odrzucił klucz konta.',
    'no-entitlement': 'Ten klucz nie ma dostępu do subskrypcji Go.',
    'grok-signed-out': 'Grok jest wylogowany. Aby się zalogować, uruchom grok login.',
    'grok-team': 'Limitami zarządza zespół.',
    'grok-api-key': 'Grok używa klucza API. Limity subskrypcji nie są dostępne.',
    'grok-endpoint': 'Punkt końcowy modelu Grok nie podaje limitów subskrypcji.',
    'grok-self-metered': 'Zużycie jest rozliczane poza subskrypcją Grok.',
    'grok-no-billing': 'Grok nie udostępnia danych o rozliczeniach.',
    'grok-shell-route': 'W tym trybie sprawdź limity poleceniem /usage wewnątrz Grok.',
    'grok-old-service': 'Usługa Grok w tle nie obsługuje jeszcze odczytu limitów.',
    'grok-not-installed': 'Nie znaleziono Grok CLI w ~/.local/bin/grok.'
  });

  function formatPercent(limit) {
    return Number.isFinite(limit?.remaining) ? `${Math.round(limit.remaining)}%` : '—';
  }

  function weeklyUsageTone(limit) {
    if (limit?.disabled || !Number.isFinite(limit?.remaining)) return 'neutral';
    const used = 100 - limit.remaining;
    if (used >= 95) return 'red';
    if (used > 85) return 'yellow';
    if (used >= 50) return 'blue';
    return 'neutral';
  }

  const GROK_WINDOWS = [
    { key: 'weekly', short: 'T-', label: 'Pozostało w tygodniu', aria: 'Pozostały limit tygodniowy' },
    { key: 'monthly', short: 'M-', label: 'Pozostało w miesiącu', aria: 'Pozostały limit miesięczny' }
  ];

  function formatGrokBadge(group, snapshot, staleSuffix) {
    const window = GROK_WINDOWS.find(({ key }) => Number.isFinite(group?.[key]?.remaining));
    const label = window?.short ?? '';
    const value = window ? formatPercent(group[window.key]) : group?.account === 'grok-signed-out' ? 'Wylog.' : '—';
    const account = ACCOUNT_MESSAGES[group?.account];
    const reading = account || (window ? `${window.aria}: ${value}` : 'brak danych o limicie');
    return {
      weekly: { label, value, text: label ? `${label} ${value}` : value },
      fiveHour: null,
      ariaLabel: `Grok · ${reading}${staleSuffix}`,
      stale: Boolean(snapshot?.stale && (window || account || group?.plan))
    };
  }

  function formatBadgeState({ provider, snapshot, formatDate }) {
    const group = snapshot?.groups?.find(entry => provider !== 'agy' || entry.gemini);
    const name = PROVIDERS[provider] + (provider === 'agy' ? ' · Gemini' : '');
    const staleSuffix = snapshot?.stale && Number.isFinite(snapshot.readAt)
      ? ` · Ostatni odczyt: ${formatDate(snapshot.readAt)}`
      : '';
    const tone = weeklyUsageTone(group?.weekly);
    if (provider === 'grok') return { ...formatGrokBadge(group, snapshot, staleSuffix), tone };

    const weeklyValue = formatPercent(group?.weekly);
    const fiveHourValue = formatPercent(group?.fiveHour);
    const hasWeekly = weeklyValue !== '—';
    const hasFiveHour = fiveHourValue !== '—';

    const codex = provider === 'codex';
    const line = (label, value) => ({ label, value, text: label + ' ' + value });
    const weekly = line(codex ? 'Tydz.' : 'T-', weeklyValue);
    const fiveHour = codex || hasFiveHour ? line(codex ? '5 h' : '5h-', fiveHourValue) : null;

    const weeklyReading = ACCOUNT_MESSAGES[group?.account] || (hasWeekly ? weeklyValue : 'brak danych');
    const fiveHourSuffix = hasFiveHour ? ` · Pozostały limit w oknie 5 h: ${fiveHourValue}` : '';

    return {
      weekly,
      fiveHour,
      tone,
      ariaLabel: `${name} · Pozostały limit tygodniowy: ${weeklyReading}${fiveHourSuffix}${staleSuffix}`,
      stale: Boolean(snapshot?.stale && (hasWeekly || hasFiveHour))
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      validIds,
      formatBadgeState,
      formatPercent
    };
  }

  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const api = window.subscriptionUsageApi;
  const dialog = document.getElementById('subscriptionUsage');
  const title = document.getElementById('subscriptionTitle');
  const content = document.getElementById('subscriptionLimits');
  const status = document.getElementById('subscriptionStatus');
  const closeButton = document.getElementById('subscriptionClose');
  const badges = [...document.querySelectorAll('[data-usage-provider]')];
  if (!dialog || !title || !content || !status || !closeButton) return;

  const choices = document.getElementById('usageChoices');
  const controls = new Map();
  let hidden = new Set();
  try { hidden = validIds(JSON.parse(window.localStorage.getItem(preference))); } catch { /* Defaults. */ }
  let installed = new Set();
  let generation = 0;
  let retryTimer;
  const hint = document.getElementById('usageHint');
  const initialHint = hint?.textContent;
  if (api?.installed && choices) {
    const strip = document.querySelector('.subscription-badges');
    for (const [id, name] of Object.entries(CLI_ONLY)) {
      const button = element('button', 'subscription-badge cli-only', name);
      button.type = 'button';
      button.dataset.usageProvider = id;
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-controls', 'subscriptionUsage');
      button.setAttribute('aria-expanded', 'false');
      strip.append(button);
      badges.push(button);
    }
    for (const button of badges) {
      button.hidden = true;
      const id = button.dataset.usageProvider;
      const label = element('label', 'usage-choice');
      const box = element('input');
      box.type = 'checkbox';
      box.dataset.usageChoice = id;
      box.checked = !hidden.has(id);
      box.addEventListener('change', () => {
        if (box.checked) hidden.delete(id);
        else hidden.add(id);
        applyVisibility(button);
        if (!button.hidden) refresh(button);
        try {
          window.localStorage.setItem(preference, JSON.stringify([...hidden]));
        } catch {
          document.getElementById('usageHint').textContent = 'Nie udało się zapisać ustawienia. Zmiana obowiązuje do zamknięcia okna.';
        }
      });
      label.append(box, document.createTextNode(names[id]));
      label.hidden = true;
      choices.append(label);
      controls.set(id, { label, box });
    }
  }

  function applyVisibility(button) {
    const id = button.dataset.usageProvider;
    button.hidden = !installed.has(id) || hidden.has(id);
    if (button.hidden && selected === button) closeDialog(false);
    const control = controls.get(id);
    if (control) {
      control.label.hidden = !installed.has(id);
      control.box.checked = !hidden.has(id);
    }
  }

  const labels = { 'Gemini Models': 'Gemini', 'Claude and GPT models': 'Claude i GPT' };
  const date = new Intl.DateTimeFormat('pl-PL', { dateStyle: 'medium', timeStyle: 'short' });
  const formatDate = value => date.format(value);
  const snapshots = new Map();
  const pending = new Set();
  let selected = null;

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value) node.textContent = value;
    return node;
  }

  function setBadgeLine(button, windowKey, line) {
    const row = button.querySelector(`[data-usage-window="${windowKey}"]`);
    if (!row) return;
    if (!line) {
      row.hidden = true;
      return;
    }
    row.hidden = false;
    const prefix = row.querySelector('.subscription-badge__prefix');
    const value = row.querySelector('.subscription-badge__value');
    if (prefix && value) {
      prefix.textContent = line.label ? `${line.label} ` : '';
      value.textContent = line.value;
    } else {
      row.textContent = line.text;
    }
  }

  function updateBadge(button) {
    const provider = button.dataset.usageProvider;
    if (Object.hasOwn(CLI_ONLY, provider)) {
      button.title = CLI_ONLY[provider] + ' · dostępny w terminalu';
      return;
    }
    const state = formatBadgeState({
      provider,
      snapshot: snapshots.get(provider),
      formatDate
    });
    setBadgeLine(button, 'weekly', state.weekly);
    setBadgeLine(button, 'fiveHour', state.fiveHour);
    button.dataset.hasFiveHour = String(Boolean(state.fiveHour));
    button.dataset.stale = String(state.stale);
    button.dataset.weeklyUsageTone = state.tone;
    button.setAttribute('aria-label', state.ariaLabel);
    button.title = state.ariaLabel;
  }

  function quotaRow(label, limit, groupName, { showMissingReset = true } = {}) {
    const row = element('div', 'subscription-limit');
    const heading = element('div', 'subscription-limit__heading');
    const value = limit?.disabled ? 'Nieaktywny' : formatPercent(limit);
    heading.append(element('span', null, label), element('strong', null, value));
    row.append(heading);
    if (Number.isFinite(limit?.remaining)) {
      const bar = element('progress');
      bar.max = 100;
      bar.value = limit.remaining;
      bar.setAttribute('aria-label', `${groupName} · ${label}`);
      bar.setAttribute('aria-valuetext', value);
      row.append(bar);
    }
    const reset = limit?.resetsAt ? formatDate(limit.resetsAt) : '—';
    if (limit?.resetsAt || showMissingReset) {
      row.append(element('small', 'subscription-limit__reset', `Odnowienie: ${reset}`));
    }
    return row;
  }

  function renderDialog() {
    if (!selected) return;
    const provider = selected.dataset.usageProvider;
    const snapshot = snapshots.get(provider);
    const heading = provider === 'agy'
      ? 'Antigravity · limity Gemini i pozostałych grup'
      : PROVIDERS[provider] + ' · limity subskrypcji';
    title.textContent = heading;
    content.replaceChildren();
    if (Object.hasOwn(CLI_ONLY, provider)) {
      title.textContent = CLI_ONLY[provider] + ' · terminal';
      content.append(element('p', 'subscription-group', 'Uruchom w terminalu poleceniem „' + provider + '”.'));
      status.textContent = 'Ten dostawca nie udostępnia limitów w aplikacji.';
      return;
    }
    for (const group of snapshot?.groups ?? []) {
      if (group.account && ACCOUNT_MESSAGES[group.account]) {
        content.append(element('p', 'subscription-group', ACCOUNT_MESSAGES[group.account]));
        continue;
      }
      const name = Object.hasOwn(labels, group.name) ? labels[group.name] : group.name;
      const section = element('section', 'subscription-group');
      if (provider === 'grok') {
        if (group.plan) section.append(element('h3', null, `Plan: ${group.plan}`));
        const windows = GROK_WINDOWS.filter(({ key }) => group[key]);
        for (const { key, label } of windows) {
          section.append(quotaRow(label, group[key], name, { showMissingReset: false }));
        }
        if (!windows.some(({ key }) => Number.isFinite(group[key].remaining))) {
          section.append(element('p', null, 'Grok nie podał pozostałego limitu.'));
        }
        if (group.partial) section.append(element('p', null, 'Grok podał częściowe dane.'));
        content.append(section);
        continue;
      }
      section.append(
        element('h3', null, provider === 'agy' && group.gemini ? `${name} · wskaźnik HUD` : name),
        quotaRow('Pozostało w tygodniu', group.weekly, name),
        quotaRow('Pozostało w oknie 5 h', group.fiveHour, name)
      );
      if (provider === 'opencode') section.append(quotaRow('Pozostało w miesiącu', group.monthly, name));
      content.append(section);
    }
    if (snapshot) {
      const prefix = snapshot.stale ? 'Ostatni dostępny odczyt' : 'Odczyt';
      status.textContent = `${prefix}: ${formatDate(snapshot.readAt)}`;
    } else {
      status.textContent = pending.has(provider) ? 'Odczytywanie limitów…' : 'Limity niedostępne.';
    }
  }

  function positionDialog() {
    if (!selected) return;
    const rect = selected.getBoundingClientRect();
    const right = Math.max(12, Math.min(window.innerWidth - 12, window.innerWidth - rect.right));
    dialog.style.setProperty('--subscription-top', `${Math.round(rect.bottom + 8)}px`);
    dialog.style.setProperty('--subscription-right', `${right}px`);
  }

  function closeDialog(restoreFocus) {
    if (!selected) return;
    const button = selected;
    selected = null;
    button.setAttribute('aria-expanded', 'false');
    dialog.close();
    if (restoreFocus) button.focus();
  }

  async function refresh(button) {
    const provider = button.dataset.usageProvider;
    if (!api || button.hidden || document.hidden || pending.has(provider) || !Object.hasOwn(PROVIDERS, provider)) return;
    pending.add(provider);
    if (button === selected && !snapshots.has(provider)) renderDialog();
    try {
      snapshots.set(provider, await api.read(provider));
    } catch {
      const snapshot = snapshots.get(provider);
      if (snapshot) snapshots.set(provider, { ...snapshot, stale: true });
    } finally {
      pending.delete(provider);
    }
    updateBadge(button);
    if (button === selected) {
      renderDialog();
      positionDialog();
    }
  }

  for (const button of badges) {
    updateBadge(button);
    button.addEventListener('click', () => {
      if (button === selected) return closeDialog(true);
      selected?.setAttribute('aria-expanded', 'false');
      selected = button;
      selected.setAttribute('aria-expanded', 'true');
      positionDialog();
      renderDialog();
      if (!dialog.open) dialog.show();
      closeButton.focus();
      refresh(button);
    });
  }

  closeButton.addEventListener('click', () => closeDialog(true));
  document.addEventListener('keydown', event => {
    if (dialog.open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDialog(true);
    }
  }, true);
  function closeOutside(event) {
    if (dialog.open && !dialog.contains(event.target) && !badges.some(button => button.contains(event.target))) {
      closeDialog(false);
    }
  }
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  window.addEventListener('resize', positionDialog);
  if (api) {
    async function refreshVisible() {
      if (document.hidden) return;
      if (api.installed && choices) {
        const request = ++generation;
        let ids;
        try {
          ids = validIds(await api.installed());
        } catch {
          if (request !== generation) return;
          document.getElementById('usageSettings').hidden = false;
          hint.textContent = 'Nie udało się wykryć CLI. Ponawiam odczyt…';
          if (!retryTimer) retryTimer = window.setTimeout(() => {
            retryTimer = null;
            refreshVisible();
          }, 5000);
          return;
        }
        if (request !== generation) return;
        if (retryTimer) window.clearTimeout(retryTimer);
        retryTimer = null;
        if (hint.textContent.includes('Ponawiam odczyt')) hint.textContent = initialHint;
        const changed = ids.size !== installed.size || [...ids].some(id => !installed.has(id));
        installed = ids;
        badges.forEach(applyVisibility);
        document.getElementById('usageSettings').hidden = !installed.size;
        if (changed) window.dispatchEvent(new window.Event('cli-installations-changed'));
      }
      badges.forEach(refresh);
    }
    document.getElementById('providerRefresh')?.addEventListener('click', refreshVisible);
    document.getElementById('settingsToggle')?.addEventListener('click', refreshVisible);
    window.addEventListener('storage', event => {
      if (event.key !== preference || !api.installed || !choices) return;
      try { hidden = validIds(JSON.parse(event.newValue)); } catch { return; }
      badges.forEach(applyVisibility);
      badges.forEach(refresh);
    });
    document.addEventListener('visibilitychange', refreshVisible);
    window.addEventListener('focus', refreshVisible);
    window.setInterval(refreshVisible, 60_000);
    refreshVisible();
  }
})();
