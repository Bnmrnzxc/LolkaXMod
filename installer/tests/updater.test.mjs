// Тесты контроллера самообновления LolkaXMod Installer (C4).
// Запуск: node --test tests/updater.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  RELEASES_URL,
  isSilentUpdateError,
  canAutoInstallUpdate,
  createUpdaterController,
} from '../src/updater.mjs';

function makeMockAutoUpdater() {
  const ee = new EventEmitter();
  ee.autoDownload = true;
  ee.autoInstallOnAppQuit = true;
  ee.allowPrerelease = true;
  ee.checkCalls = 0;
  ee.downloadCalls = 0;
  ee.quitCalls = [];
  ee.nextCheck = async () => {};
  ee.nextDownload = async () => {};
  ee.checkForUpdates = async () => {
    ee.checkCalls++;
    return ee.nextCheck();
  };
  ee.downloadUpdate = async () => {
    ee.downloadCalls++;
    return ee.nextDownload();
  };
  ee.quitAndInstall = (isSilent, forceRunAfter) => {
    ee.quitCalls.push({ isSilent, forceRunAfter });
  };
  return ee;
}

test('canAutoInstallUpdate: Windows packaged и Linux AppImage -> true; Linux без APPIMAGE и dev -> false', () => {
  assert.equal(canAutoInstallUpdate({ platform: 'win32', isPackaged: true, env: {} }), true);
  assert.equal(canAutoInstallUpdate({ platform: 'win32', isPackaged: false, env: {} }), false);
  assert.equal(
    canAutoInstallUpdate({ platform: 'linux', isPackaged: true, env: { APPIMAGE: '/tmp/app.AppImage' } }),
    true,
  );
  assert.equal(canAutoInstallUpdate({ platform: 'linux', isPackaged: true, env: {} }), false);
});

test('isSilentUpdateError распознаёт 404/403 (приватный репо) и сетевые ошибки', () => {
  assert.equal(isSilentUpdateError(new Error('HttpError: 404 Not Found')), true);
  assert.equal(isSilentUpdateError(new Error('403 Forbidden')), true);
  assert.equal(isSilentUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED')), true);
  assert.equal(isSilentUpdateError(new Error('getaddrinfo ENOTFOUND github.com')), true);
  assert.equal(isSilentUpdateError(new Error('No published versions on GitHub')), true);
  assert.equal(isSilentUpdateError(new Error('sha512 checksum mismatch')), false);
});

test('полный цикл: check -> available -> download-progress -> downloaded -> quitAndInstall', async () => {
  const mock = makeMockAutoUpdater();
  const history = [];
  const ctrl = createUpdaterController({
    autoUpdater: mock,
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'win32',
    onStateChange: (s) => history.push(s.status),
  });

  assert.equal(mock.autoDownload, false);
  assert.equal(mock.autoInstallOnAppQuit, false);

  mock.nextCheck = async () => {
    mock.emit('checking-for-update');
    mock.emit('update-available', { version: '0.2.0' });
  };
  const s1 = await ctrl.check({ silent: true });
  assert.equal(s1.status, 'available');
  assert.equal(s1.availableVersion, '0.2.0');
  assert.equal(s1.canAutoInstall, true);

  mock.nextDownload = async () => {
    mock.emit('download-progress', { percent: 42.4 });
    mock.emit('update-downloaded', { version: '0.2.0' });
  };
  const s2 = await ctrl.download();
  assert.equal(s2.status, 'downloaded');
  assert.equal(s2.percent, 100);
  assert.ok(history.includes('downloading'));

  assert.equal(ctrl.install(), true);
  assert.deepEqual(mock.quitCalls, [{ isSilent: false, forceRunAfter: true }]);
});

test('тихая обработка 404 (приватный репозиторий) при фоновой и ручной проверке', async () => {
  const mock = makeMockAutoUpdater();
  const ctrl = createUpdaterController({
    autoUpdater: mock,
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'linux',
    env: { APPIMAGE: '/tmp/LolkaXMod.AppImage' },
  });

  mock.nextCheck = async () => {
    const err = new Error('HttpError: 404 Not Found');
    mock.emit('error', err);
    throw err;
  };

  // Фоновая проверка при старте: тихо возвращается в idle без ошибки.
  const silentState = await ctrl.check({ silent: true });
  assert.equal(silentState.status, 'idle');
  assert.equal(silentState.message, '');

  // Ручная проверка: мягкое состояние unavailable, а не error.
  const manualState = await ctrl.check({ silent: false });
  assert.equal(manualState.status, 'unavailable');
  assert.match(manualState.message, /недоступны|закрыт/i);
});

test('Linux без APPIMAGE (.deb / unpacked): canAutoInstall=false, download открывает страницу релиза', async () => {
  const mock = makeMockAutoUpdater();
  const opened = [];
  const ctrl = createUpdaterController({
    autoUpdater: mock,
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'linux',
    env: {},
    openExternal: async (url) => opened.push(url),
  });

  mock.nextCheck = async () => {
    mock.emit('update-available', { version: '0.2.0' });
  };
  const s1 = await ctrl.check({ silent: true });
  assert.equal(s1.status, 'available');
  assert.equal(s1.canAutoInstall, false);

  await ctrl.download();
  assert.equal(mock.downloadCalls, 0);
  assert.deepEqual(opened, [RELEASES_URL]);
});

test('ошибка скачивания (например SHA-512) переводит в состояние error', async () => {
  const mock = makeMockAutoUpdater();
  const ctrl = createUpdaterController({
    autoUpdater: mock,
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'win32',
  });

  mock.nextCheck = async () => {
    mock.emit('update-available', { version: '0.2.0' });
  };
  await ctrl.check({ silent: true });

  mock.nextDownload = async () => {
    const err = new Error('sha512 checksum mismatch');
    mock.emit('error', err);
    throw err;
  };
  const s = await ctrl.download();
  assert.equal(s.status, 'error');
  assert.match(s.message, /sha512/i);
});

test('dev-режим (isPackaged=false): фоновая проверка -> idle, ручная -> unavailable', async () => {
  const mock = makeMockAutoUpdater();
  const ctrl = createUpdaterController({
    autoUpdater: mock,
    currentVersion: '0.1.0',
    isPackaged: false,
    platform: 'linux',
  });
  const s1 = await ctrl.check({ silent: true });
  assert.equal(s1.status, 'idle');
  assert.equal(mock.checkCalls, 0);

  const s2 = await ctrl.check({ silent: false });
  assert.equal(s2.status, 'unavailable');
  assert.equal(mock.checkCalls, 0);
});

test('main.mjs использует pathToFileURL для динамических import (Windows ESM)', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const mainSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.mjs'),
    'utf8',
  );
  assert.match(mainSrc, /import\(pathToFileURL\(DETECT_PATH\)\.href\)/);
  assert.match(mainSrc, /import\(pathToFileURL\(BACKEND_PATH\)\.href\)/);
  assert.doesNotMatch(mainSrc, /import\(DETECT_PATH\)/);
  assert.doesNotMatch(mainSrc, /import\(BACKEND_PATH\)/);
});
