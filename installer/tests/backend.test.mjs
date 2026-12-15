// Тесты backend'а патчера LolkaXMod (B2).
// Запуск: node --test tests/backend.test.mjs
//
// Полный цикл на временной копии чистого бинарника 2.0.65 и временном
// system-root (etc/pacman.d + etc/apt/apt.conf.d) на каждый фикстур,
// без касания системного /opt/lolka-x, /etc, /usr/local и без sudo/pkexec.
//
// Фикстуры: LOLKAX_CLEAN_BIN (путь к чистому бинарнику Lolka X) + реальный patches.json.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectClient } from '../src/detect.mjs';
import { buildPkexecArgv, runBackend } from '../src/pkexec.mjs';
import { pacmanHookPath, aptConfPath, applyPyPath, libPatchesPath, libDir } from '../src/hooks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER_DIR = path.resolve(HERE, '..');
const REPO_DIR = path.resolve(INSTALLER_DIR, '..');
const PATCHES_PATH = path.join(REPO_DIR, 'patches.json');
const BACKEND = path.join(INSTALLER_DIR, 'src', 'backend.mjs');
const APPLY_PY_SRC = path.join(INSTALLER_DIR, 'resources', 'lolkaxmod-hook-apply.py');
const CLEAN_BIN = process.env.LOLKAX_CLEAN_BIN ?? '';

const available = Boolean(CLEAN_BIN) && fs.existsSync(CLEAN_BIN) && fs.existsSync(PATCHES_PATH);
const skipReason = available
  ? false
  : 'чистый бинарник не задан (передайте LOLKAX_CLEAN_BIN=/path/to/clean/lolka-x)';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lolkax-b2-'));

const cleanBuf = available ? fs.readFileSync(CLEAN_BIN) : null;
const cleanSha = cleanBuf ? crypto.createHash('sha256').update(cleanBuf).digest('hex') : null;
const subsDoc = JSON.parse(fs.readFileSync(PATCHES_PATH, 'utf8'));
const allSubIds = subsDoc.platforms.linux.subs.map((s) => s.id);

function makeSysroot(name) {
  const sys = path.join(root, `${name}-sys`);
  fs.mkdirSync(path.join(sys, 'etc', 'pacman.d'), { recursive: true });
  fs.mkdirSync(path.join(sys, 'etc', 'apt', 'apt.conf.d'), { recursive: true });
  return sys;
}

/** Новая установка: клиент внутри своего system-root (<sys>/opt/lolka-x), каталоги 0755.
 * Ревью B2 #3: когда фикстура лежит внутри systemRoot, обход каталогов в
 * assertSafeTarget завершается на <sys> и не упирается в world-writable TMPDIR. */
function makeInstall(name) {
  const sys = makeSysroot(name);
  const dir = path.join(sys, 'opt', 'lolka-x');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const d of [sys, path.join(sys, 'opt'), dir, binDir]) {
    fs.chmodSync(d, 0o755);
  }
  const bin = path.join(binDir, 'lolka-x');
  fs.copyFileSync(CLEAN_BIN, bin);
  fs.chmodSync(bin, 0o755);
  return { dir, bin, sys };
}

/** Запуск backend.mjs текущим node; возвращает { code, json, stderr, stdout }. */
function run(args) {
  const r = spawnSync(process.execPath, [BACKEND, ...args], { encoding: 'utf8' });
  const line = r.stdout.trim().split('\n').filter(Boolean).pop();
  let json = null;
  try {
    json = JSON.parse(line);
  } catch {
    /* stdout не JSON — вернём как есть */
  }
  return { code: r.status, json, stderr: r.stderr, stdout: r.stdout };
}

function install(fx, extra = []) {
  const r = run(['install', fx.dir, '--system-root', fx.sys, ...extra]);
  return r;
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// --- status -------------------------------------------------------------------

test('status чистой копии: JSON, clean, без бэкапа и без авто-перенакатча', { skip: skipReason }, () => {
  const fx = makeInstall('status-clean');
  const { code, json } = run(['status', fx.dir, '--system-root', fx.sys]);
  assert.equal(code, 0);
  assert.equal(json.ok, true);
  assert.equal(json.cmd, 'status');
  assert.equal(json.found, true);
  assert.equal(json.state, 'clean');
  assert.match(json.version ?? '', /^\d+\.\d+\.\d+$/);
  assert.equal(json.backupExists, false);
  assert.equal(json.autoRepatchInstalled, false);
  assert.equal(json.hook, null);
});

// --- install --auto-repatch ---------------------------------------------------

test('install --auto-repatch: патч 5/5, бэкап+sha256, lib dir, хуки pacman и apt', { skip: skipReason }, () => {
  const fx = makeInstall('install-1');
  const r = install(fx);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.cmd, 'install');
  assert.deepEqual(r.json.applied, allSubIds);
  assert.deepEqual(r.json.already, []);
  assert.equal(r.json.backupCreated, true);
  assert.equal(r.json.state, 'patched');

  // Бинарник пропатчен.
  const det = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(det.state, 'patched');
  assert.equal(det.matchedCount, 5);

  // Бэкап = нетронутый оригинал, sha256 совпадает.
  const bak = fx.bin + '.lolkaxmod.orig';
  const sha = fs.readFileSync(bak + '.sha256', 'utf8').trim();
  assert.equal(sha, cleanSha);
  assert.ok(fs.readFileSync(bak).equals(cleanBuf), 'бэкап побайтово равен оригиналу');

  // lib dir: apply.py (исполняемый) + patches.json.
  const py = applyPyPath(fx.sys);
  assert.ok(fs.existsSync(py), 'apply.py установлен в lib dir');
  assert.ok(fs.statSync(py).mode & 0o111, 'apply.py исполняемый');
  assert.ok(fs.readFileSync(py).equals(fs.readFileSync(APPLY_PY_SRC)));
  assert.ok(fs.existsSync(libPatchesPath(fx.sys)));
  assert.ok(fs.readFileSync(libPatchesPath(fx.sys)).equals(fs.readFileSync(PATCHES_PATH)));

  // Хуки: pacman и apt (оба каталога есть в fx.sys).
  const hook = fs.readFileSync(pacmanHookPath(fx.sys), 'utf8');
  assert.ok(hook.includes('PostTransaction'));
  assert.ok(hook.includes('opt/lolka-x/bin/lolka-x'));
  assert.ok(hook.includes(`Exec = ${py}`));
  const apt = fs.readFileSync(aptConfPath(fx.sys), 'utf8');
  assert.ok(apt.includes('DPkg::Post-Invoke'));
  assert.ok(apt.includes(py));

  // status после установки отражает всё.
  const st = run(['status', fx.dir, '--system-root', fx.sys]);
  assert.equal(st.json.state, 'patched');
  assert.equal(st.json.backupExists, true);
  assert.equal(st.json.autoRepatchInstalled, true);
  assert.equal(st.json.hook, 'pacman');
});

test('повторный install идемпотентен: applied=[], бэкап не перезаписан', { skip: skipReason }, () => {
  const fx = makeInstall('install-idem');
  const r = install(fx);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.backupCreated, true);
  const bak = fx.bin + '.lolkaxmod.orig';
  const bakBefore = fs.readFileSync(bak);

  const r2 = install(fx);
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(r2.json.applied, []);
  assert.deepEqual(r2.json.already, allSubIds);
  assert.equal(r2.json.backupCreated, false);
  assert.ok(fs.readFileSync(bak).equals(bakBefore), 'бэкап не изменился');
  assert.ok(fs.readFileSync(bak + '.sha256', 'utf8').trim() === cleanSha);

  const det = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(det.state, 'patched');
});

test('install --no-auto-repatch: патчится, но без lib dir и хуков', { skip: skipReason }, () => {
  const fx = makeInstall('install-nolib');
  const r = install(fx, ['--no-auto-repatch']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.autoRepatch, null);
  assert.equal(detectClient(fx.dir, PATCHES_PATH).state, 'patched');
  assert.equal(fs.existsSync(libDir(fx.sys)), false);
  assert.equal(fs.existsSync(pacmanHookPath(fx.sys)), false);
});

// --- apply.py (хук-скрипт) ----------------------------------------------------

test('apply.py на свежей чистой копии: авто-перенакатч 5/5, exit 0', { skip: skipReason }, () => {
  const fx = makeInstall('apply-fresh');
  const r = install(fx);
  assert.equal(r.code, 0, r.stderr);
  const py = applyPyPath(fx.sys);
  const patches = libPatchesPath(fx.sys);

  // Новая свежая копия (эмуляция обновления клиента патч-менеджером).
  const fx2 = makeInstall('apply-fresh-2');
  assert.equal(detectClient(fx2.dir, PATCHES_PATH).state, 'clean');

  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'n/a' }; // уведомления глушим
  const ap = spawnSync('python3', [py, fx2.bin, patches], { encoding: 'utf8', env });
  assert.equal(ap.status, 0, ap.stderr);
  const det = detectClient(fx2.dir, PATCHES_PATH);
  assert.equal(det.state, 'patched');
  assert.equal(det.matchedCount, 5);

  // Повторный запуск — идемпотентен.
  const ap2 = spawnSync('python3', [py, fx2.bin, patches], { encoding: 'utf8', env });
  assert.equal(ap2.status, 0, ap2.stderr);
  assert.equal(detectClient(fx2.dir, PATCHES_PATH).state, 'patched');
});

test('apply.py на мусорном файле: exit 0 + диагностика о несовместимости', { skip: skipReason }, () => {
  const fx = makeInstall('apply-junk');
  install(fx);
  const py = applyPyPath(fx.sys);
  const patches = libPatchesPath(fx.sys);

  const junk = path.join(root, 'junk-lolka-x');
  fs.writeFileSync(junk, Buffer.alloc(4096, 0x41));

  const env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'n/a' };
  const ap = spawnSync('python3', [py, junk, patches], { encoding: 'utf8', env });
  assert.equal(ap.status, 0, 'apply.py не должен ломать pacman/apt: всегда exit 0');
  assert.match(ap.stderr, /сигнатуры не совпали|несовместим/i);
});

// --- uninstall / restore ------------------------------------------------------

test('uninstall: откат к оригиналу (побайтово), хуки и lib dir удалены', { skip: skipReason }, () => {
  const fx = makeInstall('uninstall-1');
  const r = install(fx);
  assert.equal(r.code, 0, r.stderr);

  const r2 = run(['uninstall', fx.dir, '--system-root', fx.sys]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.json.ok, true);
  assert.deepEqual(r2.json.reverted, allSubIds);
  assert.equal(r2.json.libRemoved, true);

  // Бинарник побайтово равен оригиналу.
  assert.ok(fs.readFileSync(fx.bin).equals(cleanBuf), 'uninstall вернул оригинальный бинарник');
  const det = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(det.state, 'clean');
  assert.equal(det.matchedCount, 0);

  // Хуки и lib dir удалены.
  assert.equal(fs.existsSync(pacmanHookPath(fx.sys)), false);
  assert.equal(fs.existsSync(aptConfPath(fx.sys)), false);
  assert.equal(fs.existsSync(libDir(fx.sys)), false);
});

test('restore после install: оригинал по SHA-256, хуки удалены', { skip: skipReason }, () => {
  const fx = makeInstall('restore-1');
  const r = install(fx);
  assert.equal(r.code, 0, r.stderr);

  const r2 = run(['restore', fx.dir, '--system-root', fx.sys]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.json.ok, true);
  assert.equal(r2.json.sha256, cleanSha);

  assert.ok(fs.readFileSync(fx.bin).equals(cleanBuf), 'restore вернул оригинальный бинарник');
  assert.equal(detectClient(fx.dir, PATCHES_PATH).state, 'clean');
  assert.equal(fs.existsSync(pacmanHookPath(fx.sys)), false, 'хук pacman удалён');
  assert.equal(fs.existsSync(aptConfPath(fx.sys)), false, 'хук apt удалён');
  assert.equal(fs.existsSync(libDir(fx.sys)), false, 'lib dir удалён (ревью B2 #5)');
});

test('restore без бэкапа: код NO_BACKUP (exit 2) с подсказкой', { skip: skipReason }, () => {
  const fx = makeInstall('restore-nobackup');
  const r = run(['restore', fx.dir, '--system-root', fx.sys]);
  assert.equal(r.code, 2);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.code, 'NO_BACKUP');
  assert.match(r.json.message, /переустановите/i);
});

test('restore при битом SHA-256 бэкапа: BACKUP_CORRUPT', { skip: skipReason }, () => {
  const fx = makeInstall('restore-corrupt');
  const r = install(fx);
  assert.equal(r.code, 0, r.stderr);
  // Повреждаем бэкап (sha256-файл остаётся прежним).
  fs.appendFileSync(fx.bin + '.lolkaxmod.orig', Buffer.from([0x00]));

  const r2 = run(['restore', fx.dir, '--system-root', fx.sys]);
  assert.equal(r2.code, 1);
  assert.equal(r2.json.ok, false);
  assert.equal(r2.json.code, 'BACKUP_CORRUPT');
  assert.match(r2.json.message, /SHA-256/i);
});

// --- негативные проверки цели -------------------------------------------------

test('install на symlink-цели: UNSAFE_TARGET, ничего не записано', { skip: skipReason }, () => {
  const fx = makeInstall('symtarget');
  fs.rmSync(fx.bin);
  fs.copyFileSync(CLEAN_BIN, path.join(root, 'real-lolka-x'));
  fs.symlinkSync(path.join(root, 'real-lolka-x'), fx.bin);

  const r = install(fx);
  assert.equal(r.code, 1);
  assert.equal(r.json.code, 'UNSAFE_TARGET');
  assert.match(r.json.message, /symlink/i);
  assert.equal(fs.existsSync(path.join(root, 'real-lolka-x') + '.lolkaxmod.orig'), false, 'бэкап не создан');
});

test('install на world-writable цели: UNSAFE_TARGET', { skip: skipReason }, () => {
  const fx = makeInstall('wwtarget');
  fs.chmodSync(fx.bin, 0o777);

  const r = install(fx);
  assert.equal(r.code, 1);
  assert.equal(r.json.code, 'UNSAFE_TARGET');
  assert.match(r.json.message, /world-writable/i);
  assert.equal(detectClient(fx.dir, PATCHES_PATH).state, 'clean', 'бинарник не тронут');
});

test('install на несовместимом бинарнике: INCOMPATIBLE, ничего не записано', { skip: skipReason }, () => {
  const fx = makeInstall('incompat');
  fs.writeFileSync(fx.bin, Buffer.alloc(4096, 0x42));
  fs.chmodSync(fx.bin, 0o755);

  const r = install(fx);
  assert.equal(r.code, 1);
  assert.equal(r.json.code, 'INCOMPATIBLE');
  assert.match(r.json.message, /ничего не записано/i);
  assert.equal(fs.existsSync(fx.bin + '.lolkaxmod.orig'), false, 'бэкап не создан');
});

test('install при запущенном клиенте: CLIENT_RUNNING', { skip: skipReason }, async () => {
  const fx = makeInstall('running');
  // Подменяем фикстуру лёгким исполняемым ELF (копия /usr/bin/sleep) и запускаем
  // её по собственному пути fx.bin: argv[0] и /proc/<pid>/exe точно совпадают
  // с binPath/binReal (сравнение точных путей, ревью B2 #4).
  fs.copyFileSync('/usr/bin/sleep', fx.bin);
  fs.chmodSync(fx.bin, 0o755);
  const child = spawn(fx.bin, ['8'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 500));
  try {
    const r = install(fx);
    assert.equal(r.code, 1);
    assert.equal(r.json.code, 'CLIENT_RUNNING');
    assert.match(r.json.message, /закройте/i);
  } finally {
    child.kill();
  }
});

// --- pkexec / Electron-as-Node ------------------------------------------------

test('buildPkexecArgv: ELECTRON_RUN_AS_NODE=*** ELECTRON_NO_ASAR=1 + backend', () => {
  const argv = buildPkexecArgv({
    execPath: '/usr/lib/electron/electron',
    backendPath: '/opt/lolka-x/installer/src/backend.mjs',
    cmd: 'install',
    targetDir: '/opt/lolka-x',
    systemRoot: '/',
    autoRepatch: true,
  });
  assert.deepEqual(argv, [
    'pkexec',
    'env',
    'ELECTRON_RUN_AS_NODE=1',
    'ELECTRON_NO_ASAR=1',
    '/usr/lib/electron/electron',
    '/opt/lolka-x/installer/src/backend.mjs',
    'install',
    '/opt/lolka-x',
    '--auto-repatch',
  ]);
});

test('runBackend (без pkexec): status возвращает валидный JSON', { skip: skipReason }, async () => {
  const fx = makeInstall('runbackend');
  const res = await runBackend({
    execPath: process.execPath,
    backendPath: BACKEND,
    cmd: 'status',
    targetDir: fx.dir,
    systemRoot: fx.sys,
    needRoot: false,
  });
  assert.equal(res.code, 0);
  const json = JSON.parse(res.stdout.trim());
  assert.equal(json.ok, true);
  assert.equal(json.cmd, 'status');
  assert.equal(json.state, 'clean');
});

test('ELECTRON_RUN_AS_NODE=1: backend.mjs status работает под бинарником Electron', { skip: skipReason }, () => {
  const electronBin = path.join(INSTALLER_DIR, 'node_modules', 'electron', 'dist', 'electron');
  if (!fs.existsSync(electronBin)) {
    console.log('skip: electron бинарник не установлен');
    return;
  }
  const fx = makeInstall('electron-node');
  const r = spawnSync(electronBin, [BACKEND, 'status', fx.dir, '--system-root', fx.sys], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout.trim());
  assert.equal(json.ok, true);
  assert.equal(json.cmd, 'status');
  assert.equal(json.found, true);
  assert.equal(json.state, 'clean');
});