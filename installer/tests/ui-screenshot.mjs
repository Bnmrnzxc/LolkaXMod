// ui-screenshot.mjs — offscreen-скриншот окна LolkaXMod Installer (B3).
// Запуск: LOLKAX_INSTALL_DIR=<каталог клиента> electron --no-sandbox tests/ui-screenshot.mjs
// (из каталога installer/). Пишет PNG в путь из LOLKAX_SHOT или
// /home/bnmrn/.hermes/profiles/main/cache/scratch/lolkaxmod-installer-ui.png.
//
// Скрипт сам является main-процессом, поэтому регистрирует те же IPC-хендлеры,
// что и main.mjs (detect/meta/dialog/backend:*), но со своим окном.

import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { detectClient } from '../src/detect.mjs';
import { runBackend } from '../src/pkexec.mjs';
import { classifyBackendFailure } from '../src/ui-state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER_DIR = path.resolve(HERE, '..');
const BACKEND_PATH = path.join(INSTALLER_DIR, 'src', 'backend.mjs');
const OUT =
  process.env.LOLKAX_SHOT ??
  '/home/bnmrn/.hermes/profiles/main/cache/scratch/lolkaxmod-installer-ui.png';

function targetDir() {
  return process.env.LOLKAX_INSTALL_DIR ?? '/opt/lolka-x';
}

function backendRun(cmd, opts = {}) {
  return runBackend({
    execPath: process.execPath,
    backendPath: BACKEND_PATH,
    cmd,
    targetDir: targetDir(),
    systemRoot: process.env.LOLKAX_SYSTEM_ROOT ?? '/',
    ...opts,
  });
}

function parseBackend({ code, stdout, stderr }) {
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  try {
    return { ...JSON.parse(line), exitCode: code, stderr: stderr || undefined };
  } catch {
    return classifyBackendFailure({ code: null, exitCode: code, stderr });
  }
}

ipcMain.handle('detect', () => detectClient(targetDir(), path.resolve(INSTALLER_DIR, '..', 'patches.json')));
ipcMain.handle('meta', () => ({ installerVersion: app.getVersion(), targetDir: targetDir() }));
ipcMain.handle('dialog:chooseDir', async () => targetDir());
ipcMain.handle('backend:status', () => backendRun('status', { needRoot: false }).then(parseBackend));
ipcMain.handle('backend:install', (_e, opts = {}) =>
  backendRun('install', { ...opts, autoRepatch: opts.autoRepatch !== false }).then(parseBackend),
);
ipcMain.handle('backend:uninstall', () => backendRun('uninstall').then(parseBackend));
ipcMain.handle('backend:restore', () => backendRun('restore').then(parseBackend));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 380,
    height: 640,
    show: false,
    backgroundColor: '#17191e',
    webPreferences: {
      preload: path.join(INSTALLER_DIR, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: true,
    },
  });
  await win.loadFile(path.join(INSTALLER_DIR, 'src', 'renderer', 'index.html'));
  // Дать refreshStatus() отработать (IPC backend:status -> spawn backend.mjs).
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const image = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, image.toPNG());
  console.log('screenshot saved:', OUT, image.toPNG().length, 'bytes');
  app.quit();
});