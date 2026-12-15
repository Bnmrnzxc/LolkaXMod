// Тесты UI-состояний LolkaXMod Installer (B3).
// Запуск: node --test tests/ui.test.mjs
//
// Покрывают чистый модуль src/ui-state.mjs:
// - 5 сценариев ошибок (клиент запущен, версия несовместима, клиент не найден,
//   нет бэкапа при восстановлении, отмена/ошибка pkexec);
// - чекбокс авто-перенаката (включён по умолчанию -> installOptions.autoRepatch);
// - вью-модель карточек и блокировка кнопок во время операции;
// - классификация сбоя pkexec (отмена аутентификации / ошибка spawn).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STATE_LABELS,
  ERROR_SCENARIOS,
  formatError,
  classifyBackendFailure,
  autoRepatchIndicator,
  shortStatusText,
  buildView,
} from '../src/ui-state.mjs';

// --- Сценарий 1: клиент запущен -------------------------------------------------

test('CLIENT_RUNNING: что произошло + что делать', () => {
  const err = formatError({ ok: false, code: 'CLIENT_RUNNING', message: 'клиент запущен (/opt/lolka-x/bin/lolka-x)' });
  assert.equal(err.title, 'Клиент запущен');
  assert.match(err.what, /запущен/i);
  assert.match(err.advice, /закройте/i);
  assert.match(err.details, /lolka-x/);
});

// --- Сценарий 2: версия несовместима ---------------------------------------------

test('INCOMPATIBLE: что произошло + что делать', () => {
  const err = formatError({ ok: false, code: 'INCOMPATIBLE', message: 'сборка несовместима с patches.json' });
  assert.equal(err.title, 'Версия несовместима');
  assert.match(err.what, /не совпадает|несовместим/i);
  assert.match(err.advice, /обновите|переустановите/i);
});

// --- Сценарий 3: клиент не найден --------------------------------------------------

test('NOT_FOUND: что произошло + что делать', () => {
  const err = formatError({ ok: false, code: 'NOT_FOUND', message: 'клиент не найден в /opt/lolka-x' });
  assert.equal(err.title, 'Клиент не найден');
  assert.match(err.what, /нет бинарника|не найден/i);
  assert.match(err.advice, /выберите папку|установите клиент/i);
});

// --- Сценарий 4: нет бэкапа при восстановлении ------------------------------------

test('NO_BACKUP: что произошло + что делать', () => {
  const err = formatError({ ok: false, code: 'NO_BACKUP', exitCode: 2, message: 'резервная копия не найдена' });
  assert.equal(err.title, 'Нет резервной копии');
  assert.match(err.what, /не сохранён|не найдена/i);
  assert.match(err.advice, /переустановите/i);
  assert.match(err.advice, /восстановить lolka x/i);
});

// --- Сценарий 5: отмена/ошибка pkexec ----------------------------------------------

test('PKEXEC_CANCELLED: отмена аутентификации', () => {
  const err = formatError({ ok: false, code: 'PKEXEC_CANCELLED', message: 'pkexec: аутентификация отменена' });
  assert.equal(err.title, 'Запрос root отменён');
  assert.match(err.what, /отменили запрос пароля/i);
  assert.match(err.advice, /подтвердите запрос пароля|повторите/i);
});

test('PKEXEC_ERROR: ошибка запуска pkexec', () => {
  const err = formatError({ ok: false, code: 'PKEXEC_ERROR', message: 'spawn pkexec ENOENT' });
  assert.equal(err.title, 'Ошибка повышения прав');
  assert.match(err.advice, /policykit|pkexec/i);
});

test('classifyBackendFailure: revoked -> PKEXEC_CANCELLED, код 126 -> PKEXEC_CANCELLED, spawn error -> PKEXEC_ERROR', () => {
  assert.equal(
    classifyBackendFailure({ stderr: '==== Authentication revoked ====' }).code,
    'PKEXEC_CANCELLED',
  );
  assert.equal(classifyBackendFailure({ exitCode: 126, stderr: '' }).code, 'PKEXEC_CANCELLED');
  assert.equal(
    classifyBackendFailure({ error: new Error('spawn pkexec ENOENT') }).code,
    'PKEXEC_ERROR',
  );
  // Код backend'а пробрасывается как есть.
  assert.equal(classifyBackendFailure({ code: 'NO_BACKUP', exitCode: 2 }).code, 'NO_BACKUP');
  // Пустой вывод без кода — BACKEND_ERROR.
  assert.equal(classifyBackendFailure({ code: null, exitCode: 1, stderr: '' }).code, 'BACKEND_ERROR');
});

test('неизвестный код -> общий формат ошибки', () => {
  const err = formatError({ ok: false, code: 'SOMETHING_NEW', message: 'boom' });
  assert.equal(err.code, 'SOMETHING_NEW');
  assert.equal(err.title, 'Ошибка');
  assert.match(err.what, /boom/);
});

// --- Чекбокс авто-перенаката --------------------------------------------------------

test('чекбокс авто-перенаката: включён по умолчанию', () => {
  const view = buildView({ found: true, binPath: '/opt/lolka-x/bin/lolka-x', version: '2.0.65', state: 'clean', matchedCount: 0, totalCount: 5 }, {});
  assert.equal(view.installOptions.autoRepatch, true, 'по умолчанию авто-перенакат включён');
  assert.equal(view.state.autoRepatchInstalled, false);
  assert.equal(view.state.autoRepatchIndicator, 'Авто-перенакат: выключен');
});

test('чекбокс авто-перенаката: выключен пользователем', () => {
  const view = buildView({ found: true, state: 'clean' }, { autoRepatchEnabled: false });
  assert.equal(view.installOptions.autoRepatch, false);
});

test('индикатор авто-перенаката в карточке «Статус»', () => {
  assert.equal(autoRepatchIndicator(true), 'Авто-перенакат: включён');
  assert.equal(autoRepatchIndicator(false), 'Авто-перенакат: выключен');
  const view = buildView({ found: true, state: 'patched', autoRepatchInstalled: true }, {});
  assert.equal(view.state.autoRepatchIndicator, 'Авто-перенакат: включён');
  assert.equal(view.state.label, STATE_LABELS.patched);
});

// --- Вью-модель: карточки, кнопки, статус -------------------------------------------

test('buildView: клиент не найден — кнопка выбора папки подсвечена, действия задизейблены', () => {
  const view = buildView(null, {});
  assert.equal(view.client.found, false);
  assert.match(view.client.text, /не найден/i);
  assert.equal(view.buttons.chooseDir.highlighted, true);
  assert.equal(view.buttons.chooseDir.disabled, false, 'выбор папки активен всегда');
  assert.equal(view.buttons.install.disabled, true);
  assert.equal(view.buttons.uninstall.disabled, true);
  assert.equal(view.buttons.restore.disabled, true);
});

test('buildView: клиент найден — действия активны, выбор папки без подсветки', () => {
  const view = buildView({ found: true, binPath: '/opt/lolka-x/bin/lolka-x', version: '2.0.65', state: 'clean', matchedCount: 0, totalCount: 5 }, {});
  assert.equal(view.client.found, true);
  assert.equal(view.version, '2.0.65');
  assert.equal(view.state.label, 'оригинал');
  assert.equal(view.buttons.chooseDir.highlighted, false);
  assert.equal(view.buttons.install.disabled, false);
});

test('buildView: busy блокирует кнопки и показывает статус операции', () => {
  const status = { found: true, binPath: '/opt/lolka-x/bin/lolka-x', version: '2.0.65', state: 'clean', matchedCount: 0, totalCount: 5 };
  const view = buildView(status, { busy: true });
  assert.equal(view.busy, true);
  assert.equal(view.buttons.install.disabled, true);
  assert.equal(view.buttons.uninstall.disabled, true);
  assert.equal(view.buttons.restore.disabled, true);
  assert.equal(view.buttons.chooseDir.disabled, true);
  assert.equal(view.shortStatus, 'Выполняется операция…');
});

test('shortStatusText: все ветки', () => {
  assert.match(shortStatusText(null), /проверка клиента/i);
  assert.match(shortStatusText({ found: false }), /не найден/i);
  assert.match(shortStatusText({ found: true, running: true, state: 'clean' }), /запущен/i);
  assert.match(shortStatusText({ found: true, running: false, state: 'incompatible' }), /несовместим/i);
  assert.match(
    shortStatusText({ found: true, running: false, state: 'patched', matchedCount: 5, totalCount: 5, backupExists: true }),
    /5\/5 · бэкап есть/,
  );
});

test('ERROR_SCENARIOS: все 5 сценариев имеют title/what/advice по-русски', () => {
  const required = ['CLIENT_RUNNING', 'INCOMPATIBLE', 'NOT_FOUND', 'NO_BACKUP', 'PKEXEC_CANCELLED', 'PKEXEC_ERROR'];
  for (const code of required) {
    const sc = ERROR_SCENARIOS[code];
    assert.ok(sc, `сценарий ${code} определён`);
    assert.ok(sc.title.length > 0 && sc.what.length > 0 && sc.advice.length > 0, `${code}: непустые поля`);
  }
});
// --- B4 (ревью B3 #1): renderer — результат операции не затирается -----------
// DOM-стабы для src/renderer/renderer.js: минимальный document/window и
// preload-API. Модуль импортируется один раз (init() выполняется при import).

test('renderer: результат операции сохраняется после refreshStatus({preserveMessage})', async () => {
  const listeners = new Map();
  const els = new Map();
  function makeEl(id) {
    const el = {
      id,
      textContent: '',
      checked: false,
      disabled: false,
      dataset: {},
      classList: { toggle() {} },
      addEventListener(type, fn) { listeners.set(`${id}:${type}`, fn); },
    };
    els.set(id, el);
    return el;
  }
  const cleanStatus = { found: true, binPath: '/opt/lolka-x/bin/lolka-x', version: '2.0.65', running: false, state: 'clean', matchedCount: 0, totalCount: 5 };
  const patchedStatus = { found: true, binPath: '/opt/lolka-x/bin/lolka-x', version: '2.0.65', running: false, state: 'patched', matchedCount: 5, totalCount: 5, backupExists: true, autoRepatchInstalled: true };
  let statusCalls = 0;
  let restoreResult = { ok: true, cmd: 'restore', reverted: ['permissions-0x1d3'] };
  const api = {
    meta: async () => ({ installerVersion: '0.1.0', targetDir: '/opt/lolka-x' }),
    status: async () => (statusCalls++ === 0 ? cleanStatus : patchedStatus),
    install: async () => ({ ok: true, cmd: 'install', applied: ['permissions-0x1d3'], already: [], backupCreated: true, autoRepatch: { enabled: true } }),
    uninstall: async () => ({ ok: true, cmd: 'uninstall', reverted: ['permissions-0x1d3'] }),
    restore: async () => restoreResult,
    detect: async () => ({}),
    chooseDir: async () => null,
  };
  globalThis.document = { getElementById: (id) => els.get(id) ?? makeEl(id) };
  globalThis.window = { lolkaXMod: api };

  await import('../src/renderer/renderer.js');
  // init(): meta + refreshStatus — цепочка микрозадач с резолвящимися промисами.
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Установка: клик по install-btn (listener возвращает промис runOperation).
  await listeners.get('install-btn:click')();

  const shortStatus = els.get('short-status').textContent;
  const details = els.get('details').textContent;
  assert.match(shortStatus, /^Готово: мод установлен/);
  assert.match(shortStatus, /применено: permissions-0x1d3/);
  assert.ok(details.includes('"applied"'), 'details содержит результат установки');
  // Карточки обновились до patched-состояния, busy сброшен (кнопки активны).
  assert.equal(els.get('state').textContent, 'мод установлен');
  assert.equal(els.get('version').textContent, '2.0.65');
  assert.equal(els.get('restore-btn').disabled, false);
  // Ключевое: shortStatus НЕ затёрт renderStatus (тот показал бы «5/5 · бэкап есть»).
  assert.ok(!shortStatus.includes('бэкап есть'), 'shortStatus сохранён, а не заменён статусом');

  // Ошибка NO_BACKUP при восстановлении — сообщение и details тоже сохраняются.
  restoreResult = { ok: false, code: 'NO_BACKUP', exitCode: 2, message: 'резервная копия не найдена' };
  await listeners.get('restore-btn:click')();
  assert.match(els.get('short-status').textContent, /Нет резервной копии/);
  assert.ok(els.get('details').textContent.includes('NO_BACKUP'), 'details содержит код ошибки');
  assert.equal(els.get('state').textContent, 'мод установлен', 'карточки состояния по-прежнему обновляются');
});
