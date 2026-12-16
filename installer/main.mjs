// main.mjs — процесс Electron LolkaXMod Installer (единая база Linux/Windows,
// пока доводим Linux). B1: окно + детекция клиента. B2: IPC патчинга через
// backend.mjs (status/install/uninstall/restore), мутации — через pkexec от root.
// B3: выбор папки установки (dialog.showOpenDialog), targetDir во всех IPC,
// задержка закрытия окна во время активной операции, meta (версия/папка).

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBackend } from './src/pkexec.mjs';
import { classifyBackendFailure } from './src/ui-state.mjs';
import { createUpdaterController } from './src/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SMOKE = process.env.LOLKAX_SMOKE === '1';
// B4 (ревью B3 #3): версия установщика — из installer/package.json в dev-режиме
// (app.getVersion() иначе вернул бы версию Electron).
const PKG = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

/**
 * B4 (ревью B3 #4): путь к backend.mjs. В упакованной сборке backend.mjs
 * лежит в process.resourcesPath рядом с app.asar (extraResources) — он
 * запускается с ELECTRON_NO_ASAR=1, поэтому внутри asar быть не может.
 */
function resolveBackendPath() {
  if (app.isPackaged && process.resourcesPath) {
    const packed = path.join(process.resourcesPath, 'backend.mjs');
    if (fs.existsSync(packed)) return packed;
  }
  return path.join(__dirname, 'src', 'backend.mjs');
}
const BACKEND_PATH = resolveBackendPath();

/**
 * B4: detect.mjs тоже вынесен в resources (extraResources) и исключается
 * electron-builder из app.asar при дублировании — импортируем динамически
 * из resourcesPath в упакованной сборке.
 */
const DETECT_PATH = (app.isPackaged && process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, 'detect.mjs')))
  ? path.join(process.resourcesPath, 'detect.mjs')
  : path.join(__dirname, 'src', 'detect.mjs');
const { detectClient, defaultBinPath } = await import(pathToFileURL(DETECT_PATH).href);

function defaultInstallDir() {
  if (process.env.LOLKAX_INSTALL_DIR) return process.env.LOLKAX_INSTALL_DIR;
  // C2b (ревью #1): на win32 — каталог бинарника по умолчанию
  // (%LOCALAPPDATA%\Programs\Lolka X), а не C:\Program Files\lolka-x.
  return process.platform === 'win32' ? path.dirname(defaultBinPath()) : '/opt/lolka-x';
}

function resolvePatchesPath() {
  if (process.env.LOLKAX_PATCHES) return process.env.LOLKAX_PATCHES;
  // B4 (ревью B3 #4): в упакованной сборке patches.json скопирован в
  // process.resourcesPath через extraResources.
  if (app.isPackaged && process.resourcesPath) {
    const packed = path.join(process.resourcesPath, 'patches.json');
    if (fs.existsSync(packed)) return packed;
  }
  // dev: patches.json лежит в корне lolka-x-bin (родительский каталог installer/)
  return path.resolve(__dirname, '..', 'patches.json');
}

let mainWindow = null;
/** Папка установки, выбранная пользователем через диалог (null — по умолчанию). */
let selectedTargetDir = null;
/** Число активных backend-операций; закрытие окна во время операции задерживается. */
let activeOps = 0;
let pendingClose = false;

// --- C2b: режим обёртки --launch <dir> ----------------------------------------
// Ярлык «Lolka X» на Windows переключён на "<installerExe>" --launch "<dir>":
// процесс запускает runLaunch (тихий авто-перенакат при обновлении клиента +
// запуск LolkaX.exe) и завершается БЕЗ создания BrowserWindow.
function parseLaunchDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--launch') return argv[i + 1] ?? null;
    if (a.startsWith('--launch=')) return a.slice('--launch='.length) || null;
  }
  return null;
}
// C2b (ревью #2): в упакованном Electron EXE argv[1] — первый флаг --launch
// (Electron не резервирует argv[0]/argv[1] как в обычном node), поэтому
// парсим с slice(1), а не slice(2).
const LAUNCH_DIR = parseLaunchDir(process.argv.slice(1));

if (LAUNCH_DIR) {
  try {
    const { runLaunch } = await import(pathToFileURL(BACKEND_PATH).href);
    const result = runLaunch(LAUNCH_DIR, { patchesPath: resolvePatchesPath() });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    app.exit(result.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`lolkaxmod launch: ${err?.stack ?? err}\n`);
    app.exit(1);
  }
}

function currentTargetDir(opts = {}) {
  return opts.targetDir || selectedTargetDir || defaultInstallDir();
}

function createWindow() {
  const iconPath = path.join(__dirname, 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 380,
    height: 640,
    resizable: false,
    fullscreenable: false,
    backgroundColor: '#17191e', // графитовый фон (макет B)
    title: 'LolkaXMod Installer',
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // B3: закрытие во время активной операции задерживаем до её завершения.
  mainWindow.on('close', (event) => {
    if (activeOps > 0) {
      event.preventDefault();
      pendingClose = true;
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  // Smoke-режим: дождаться загрузки, прогнать детекцию, напечатать отчёт, выйти.
  if (SMOKE) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const report = await mainWindow.webContents.executeJavaScript('window.lolkaXMod.detect()');
        console.log('SMOKE detect:', JSON.stringify(report));
      } catch (err) {
        console.error('SMOKE detect failed:', err);
        process.exitCode = 1;
      }
      app.quit();
    });
  }
}

/** Оборачивает промис операции: учёт busy + отложенное закрытие окна. */
function withBusy(promise) {
  activeOps++;
  return promise.finally(() => {
    activeOps--;
    if (pendingClose && activeOps === 0 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
  });
}

ipcMain.handle('detect', (_event, opts = {}) =>
  detectClient(currentTargetDir(opts), resolvePatchesPath()),
);

ipcMain.handle('meta', () => ({
  // B4 (ревью B3 #3): в dev-режиме app.getVersion() отдаёт версию Electron,
  // поэтому версия установщика берётся из installer/package.json.
  installerVersion: app.isPackaged ? app.getVersion() : PKG.version,
  targetDir: currentTargetDir(),
  defaultTargetDir: defaultInstallDir(),
}));

ipcMain.handle('dialog:chooseDir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выберите папку установки Lolka X',
    defaultPath: currentTargetDir(),
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  selectedTargetDir = result.filePaths[0];
  return selectedTargetDir;
});

// --- B2: IPC патчинга ---------------------------------------------------------

/**
 * B4 (ревью B3 #2): из IPC-аргументов renderer'а берём строго allowlist
 * { targetDir, autoRepatch } — произвольный opts больше не затирает
 * execPath/backendPath/cmd/systemRoot/needRoot.
 */
function pickBackendOpts(opts = {}) {
  const picked = {};
  if (typeof opts?.targetDir === 'string' && opts.targetDir.length > 0) picked.targetDir = opts.targetDir;
  if (typeof opts?.autoRepatch === 'boolean') picked.autoRepatch = opts.autoRepatch;
  return picked;
}

/** Запуск backend.mjs: мутации — через pkexec от root, status — без повышения. */
function backendRun(cmd, opts = {}) {
  const { targetDir, autoRepatch } = pickBackendOpts(opts);
  return runBackend({
    execPath: process.execPath, // бинарник Electron; ELECTRON_RUN_AS_NODE=1 даёт чистый Node
    backendPath: BACKEND_PATH,
    cmd,
    targetDir: targetDir ?? selectedTargetDir ?? defaultInstallDir(),
    systemRoot: process.env.LOLKAX_SYSTEM_ROOT ?? '/',
    // needRoot определяется командой, а не opts renderer'а (ревью B3 #2).
    needRoot: cmd !== 'status',
    ...(autoRepatch !== undefined ? { autoRepatch } : {}),
  });
}

/** stdout backend'а — чистый JSON; оборачиваем вместе с кодом выхода. */
function parseBackend({ code, stdout, stderr }) {
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  try {
    return { ...JSON.parse(line), exitCode: code, stderr: stderr || undefined };
  } catch {
    return classifyBackendFailure({ code: null, exitCode: code, stderr });
  }
}

/** IPC backend'а с классификацией сбоя запуска (отмена pkexec и т.п.). */
function backendHandle(cmd, opts = {}) {
  return withBusy(
    backendRun(cmd, opts)
      .then(parseBackend)
      .catch((err) => classifyBackendFailure({ error: err })),
  );
}

ipcMain.handle('backend:status', (_event, opts = {}) =>
  backendRun('status', opts)
    .then(parseBackend)
    .catch((err) => classifyBackendFailure({ error: err })),
);
// autoRepatch по умолчанию true (runBackend); renderer может передать false.
ipcMain.handle('backend:install', (_event, opts = {}) => backendHandle('install', opts));
ipcMain.handle('backend:uninstall', (_event, opts = {}) => backendHandle('uninstall', opts));
ipcMain.handle('backend:restore', (_event, opts = {}) => backendHandle('restore', opts));

// --- C4: самообновление из GitHub Releases (electron-updater) -----------------
let rawAutoUpdater = null;
if (!SMOKE && !LAUNCH_DIR && app.isPackaged) {
  try {
    const mod = await import('electron-updater');
    rawAutoUpdater = mod.default?.autoUpdater ?? mod.autoUpdater ?? null;
  } catch {
    rawAutoUpdater = null;
  }
}

const updaterCtrl = createUpdaterController({
  autoUpdater: rawAutoUpdater,
  currentVersion: app.isPackaged ? app.getVersion() : PKG.version,
  isPackaged: app.isPackaged,
  platform: process.platform,
  env: process.env,
  openExternal: (url) => shell.openExternal(url),
  onStateChange: (nextState) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater:state', nextState);
    }
  },
});

ipcMain.handle('updater:state', () => updaterCtrl.getState());
ipcMain.handle('updater:check', (_event, opts = {}) => {
  if (SMOKE) return updaterCtrl.getState();
  return updaterCtrl.check({ silent: Boolean(opts?.silent) });
});
ipcMain.handle('updater:download', () => updaterCtrl.download());
ipcMain.handle('updater:install', () => updaterCtrl.install());
ipcMain.handle('updater:openRelease', () => updaterCtrl.openRelease());

app.setName('LolkaXMod Installer');

// В режиме обёртки (--launch) GUI не создаётся: процесс уже завершён app.exit выше.
if (!LAUNCH_DIR) {
  app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});