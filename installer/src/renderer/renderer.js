// renderer.js — логика окна LolkaXMod Installer (B3). ES-модуль renderer'а:
// связывает DOM с preload (window.lolkaXMod) и чистым ui-state.mjs.
import { buildView, formatError } from '../ui-state.mjs';

const api = window.lolkaXMod;

const els = {
  installerVersion: document.getElementById('installer-version'),
  client: document.getElementById('client'),
  version: document.getElementById('version'),
  state: document.getElementById('state'),
  autoRepatchIndicator: document.getElementById('auto-repatch-indicator'),
  autoRepatch: document.getElementById('auto-repatch'),
  chooseDir: document.getElementById('choose-dir-btn'),
  install: document.getElementById('install-btn'),
  uninstall: document.getElementById('uninstall-btn'),
  restore: document.getElementById('restore-btn'),
  shortStatus: document.getElementById('short-status'),
  details: document.getElementById('details'),
  targetDir: document.getElementById('target-dir'),
  checkUpdate: document.getElementById('check-update-btn'),
  updateBanner: document.getElementById('update-banner'),
  updateText: document.getElementById('update-text'),
  updateAction: document.getElementById('update-action-btn'),
  updateDismiss: document.getElementById('update-dismiss-btn'),
};

let busy = false;
let lastStatus = null;
let lastDetails = '';
let lastUpdaterState = null;

function setDetails(text) {
  lastDetails = text;
  els.details.textContent = text;
}

function render(view, { preserveShortStatus = false } = {}) {
  els.installerVersion.textContent = view.installerVersion ? `v${view.installerVersion}` : '';
  els.client.textContent = view.client.text;
  els.version.textContent = view.version;
  els.state.textContent = view.state.label;
  els.autoRepatchIndicator.textContent = view.state.autoRepatchIndicator;
  els.autoRepatch.checked = view.installOptions.autoRepatch;
  // B4 (ревью B3 #1): preserveMessage-режим — сообщение операции не затирается.
  if (!preserveShortStatus) els.shortStatus.textContent = view.shortStatus;

  els.install.disabled = view.buttons.install.disabled;
  els.uninstall.disabled = view.buttons.uninstall.disabled;
  els.restore.disabled = view.buttons.restore.disabled;
  els.chooseDir.disabled = view.buttons.chooseDir.disabled;
  els.chooseDir.classList.toggle('highlight', view.buttons.chooseDir.highlighted);
}

function renderStatus(status, { preserveMessage = false } = {}) {
  lastStatus = status;
  const view = buildView(status, {
    autoRepatchEnabled: els.autoRepatch.checked,
    busy,
    installerVersion: els.installerVersion.dataset.version ?? '',
  });
  // B4 (ревью B3 #1): карточки («Клиент», «Версия», состояние) обновляются,
  // а сообщение операции и details сохраняются в preserveMessage-режиме.
  render(view, { preserveShortStatus: preserveMessage });
  if (!preserveMessage) {
    setDetails(JSON.stringify({ targetDir: els.targetDir.textContent, status }, null, 2));
  }
}

async function renderOperationResult(cmd, result) {
  // B4 (ревью B3 #1): сначала busy = false, затем refreshStatus с
  // preserveMessage — успех/ошибка операции (NO_BACKUP, PKEXEC_CANCELLED,
  // CLIENT_RUNNING и др.) и details не затираются мгновенным renderStatus.
  busy = false;
  if (result && result.ok) {
    const bits = [];
    if (Array.isArray(result.applied) && result.applied.length) bits.push(`применено: ${result.applied.join(', ')}`);
    if (Array.isArray(result.already) && result.already.length) bits.push(`уже было: ${result.already.join(', ')}`);
    if (Array.isArray(result.reverted) && result.reverted.length) bits.push(`откачено: ${result.reverted.join(', ')}`);
    if (result.backupCreated) bits.push('бэкап создан');
    if (result.autoRepatch?.enabled) bits.push('авто-перенакат включён');
    els.shortStatus.textContent = `Готово: ${cmd === 'install' ? 'мод установлен' : cmd === 'uninstall' ? 'мод удалён' : 'Lolka X восстановлена'}${bits.length ? ` (${bits.join('; ')})` : ''}.`;
    setDetails(JSON.stringify(result, null, 2));
  } else {
    const err = formatError(result ?? {});
    els.shortStatus.textContent = `${err.title}: ${err.what} ${err.advice}`;
    setDetails(JSON.stringify({ command: cmd, result: result ?? null, error: err }, null, 2));
  }
  await refreshStatus({ preserveMessage: true });
}

async function refreshStatus({ preserveMessage = false } = {}) {
  try {
    const status = await api.status();
    renderStatus(status, { preserveMessage });
  } catch (err) {
    // B4 (ревью B3 #1): после операции не затираем сообщение и details.
    if (preserveMessage) return;
    els.shortStatus.textContent = 'Ошибка детекции: ' + (err?.message ?? err);
    setDetails(String((err && err.stack) || err));
  }
}

async function runOperation(cmd, fn) {
  busy = true;
  render(buildView(lastStatus, { autoRepatchEnabled: els.autoRepatch.checked, busy, installerVersion: els.installerVersion.dataset.version ?? '' }));
  try {
    const result = await fn();
    await renderOperationResult(cmd, result);
  } catch (err) {
    await renderOperationResult(cmd, { ok: false, code: 'BACKEND_ERROR', message: String(err?.message ?? err) });
  } finally {
    busy = false;
  }
}

els.chooseDir.addEventListener('click', async () => {
  try {
    const dir = await api.chooseDir();
    if (dir) {
      els.targetDir.textContent = dir;
      await refreshStatus();
    }
  } catch (err) {
    els.shortStatus.textContent = 'Не удалось открыть диалог выбора папки: ' + (err?.message ?? err);
  }
});

els.install.addEventListener('click', () =>
  runOperation('install', () => api.install({ autoRepatch: els.autoRepatch.checked })),
);
els.uninstall.addEventListener('click', () => runOperation('uninstall', () => api.uninstall()));
els.restore.addEventListener('click', () => runOperation('restore', () => api.restore()));
els.autoRepatch.addEventListener('change', () => {
  if (lastStatus) renderStatus(lastStatus);
});

function renderUpdater(state) {
  lastUpdaterState = state;
  if (!els.updateBanner || !state || state.status === 'idle') {
    if (els.updateBanner) els.updateBanner.hidden = true;
    if (els.checkUpdate) els.checkUpdate.disabled = false;
    return;
  }
  els.updateBanner.hidden = false;
  els.updateBanner.classList.toggle('neutral', state.status === 'checking' || state.status === 'up-to-date' || state.status === 'unavailable');
  els.updateBanner.classList.toggle('error', state.status === 'error');
  els.updateText.textContent = state.message || '';

  const showAction = state.status === 'available' || state.status === 'downloaded';
  els.updateAction.hidden = !showAction;
  els.updateAction.disabled = false;
  if (state.status === 'available') {
    els.updateAction.textContent = state.canAutoInstall ? 'Обновить' : 'Открыть релиз';
  } else if (state.status === 'downloaded') {
    els.updateAction.textContent = 'Перезапустить';
  }

  const dismissible = state.status === 'up-to-date' || state.status === 'unavailable' || state.status === 'error';
  els.updateDismiss.hidden = !dismissible;
  if (els.checkUpdate) {
    els.checkUpdate.disabled = state.status === 'checking' || state.status === 'downloading';
  }
}

if (els.checkUpdate) {
  els.checkUpdate.addEventListener('click', async () => {
    if (!api?.updater?.check) return;
    try {
      const next = await api.updater.check({ silent: false });
      renderUpdater(next);
    } catch {
      /* тихий fallback */
    }
  });
}

if (els.updateAction) {
  els.updateAction.addEventListener('click', async () => {
    if (!api?.updater || !lastUpdaterState) return;
    if (lastUpdaterState.status === 'available') {
      els.updateAction.disabled = true;
      await api.updater.download();
    } else if (lastUpdaterState.status === 'downloaded') {
      els.updateAction.disabled = true;
      await api.updater.install();
    }
  });
}

if (els.updateDismiss) {
  els.updateDismiss.addEventListener('click', () => {
    els.updateBanner.hidden = true;
  });
}

async function init() {
  try {
    if (!api || typeof api.meta !== 'function') throw new Error('preload недоступен');
    const meta = await api.meta();
    els.installerVersion.dataset.version = meta.installerVersion ?? '';
    if (meta.targetDir) els.targetDir.textContent = meta.targetDir;
  } catch {
    /* без meta не критично — статус запросим как есть */
  }
  await refreshStatus();
  if (api?.updater) {
    api.updater.onState(renderUpdater);
    api.updater.check({ silent: true }).then(renderUpdater).catch(() => {});
  }
}

// Для offscreen-скриншота (tests/ui-screenshot.mjs): перезапуск отрисовки
// после подмены состояния.
window.__lolkaxRender = (status) => renderStatus(status);
window.__lolkaxRefresh = refreshStatus;

init();