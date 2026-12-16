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
import { runLaunch } from '../src/backend.mjs';
import { buildPkexecArgv, runBackend } from '../src/pkexec.mjs';
import {
  pacmanHookPath,
  aptConfPath,
  applyPyPath,
  libPatchesPath,
  libDir,
  winShortcutStatePath,
  winLaunchArguments,
  findWinShortcuts,
  defaultWinShortcutDirs,
  repatchWinShortcuts,
  restoreWinShortcuts,
  WIN_PS_SCRIPT,
} from '../src/hooks.mjs';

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
function run(args, env = {}) {
  const r = spawnSync(process.execPath, [BACKEND, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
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

// ==============================================================================
// C2b: Windows PE (LolkaX.exe) — платформо-детект, ярлыки, runLaunch
// ==============================================================================

const WIN_BIN = process.env.LOLKAX_WIN_BIN ?? '';
const winBinAvailable = Boolean(WIN_BIN) && fs.existsSync(WIN_BIN);
const winSkipReason = winBinAvailable
  ? false
  : 'реальный LolkaX.exe не задан (передайте LOLKAX_WIN_BIN=/path/to/LolkaX.exe)';
const winSubIds = subsDoc.platforms.windows?.subs?.map((s) => s.id) ?? [];

/**
 * Синтетический PE32+ фикстур: MZ + e_lfanew=0x100 + 'PE\0\0', тело залито
 * 0x43 ('C'). Две win-сигнатуры встроены по смещениям 0x400/0x600:
 *   sub1: orig 90 90 90 90 -> patched B0 01 90 90
 *   sub2: orig 91 91 91 91 -> patched B2 02 91 91
 * Уникальность гарантирована залитым телом (0x43 нигде не 0x90/0x91).
 */
function makeSyntheticPEBuf() {
  const size = 0x2000;
  const buf = Buffer.alloc(size, 0x43);
  buf.write('MZ', 0, 'ascii');
  buf.writeUInt32LE(0x100, 0x3c);
  buf.write('PE\0\0', 0x100, 'ascii');
  // Побайтово (buf.write(string) по умолчанию кодирует UTF-8!).
  Buffer.from('90909090', 'hex').copy(buf, 0x400);
  Buffer.from('91919191', 'hex').copy(buf, 0x600);
  return buf;
}

const SYNTH_PATCHES = {
  schemaVersion: 1,
  platforms: {
    windows: {
      subs: [
        { id: 'win-syn-1', offset: 0, orig: '90909090', patched: 'b0019090' },
        { id: 'win-syn-2', offset: 0, orig: '91919191', patched: 'b2029191' },
      ],
    },
  },
};
const synthPatchesPath = path.join(root, 'synth-patches.json');
fs.writeFileSync(synthPatchesPath, `${JSON.stringify(SYNTH_PATCHES, null, 2)}\n`);
const SYNTH_ENV = { LOLKAX_PATCHES: synthPatchesPath };

/** Установка-фикстур с синтетическим LolkaX.exe (PE) в своём system-root. */
function makeWinInstall(name) {
  const sys = makeSysroot(name);
  const dir = path.join(sys, 'Programs', 'Lolka X');
  fs.mkdirSync(dir, { recursive: true });
  for (const d of [sys, path.join(sys, 'Programs'), dir]) fs.chmodSync(d, 0o755);
  const bin = path.join(dir, 'LolkaX.exe');
  fs.writeFileSync(bin, makeSyntheticPEBuf());
  fs.chmodSync(bin, 0o755);
  return { dir, bin, sys };
}

// --- платформо-детект и полный цикл на синтетическом PE -----------------------

test('status синтетического PE: platform=windows, clean, без бэкапа', () => {
  const fx = makeWinInstall('win-status');
  const { code, json } = run(['status', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(code, 0);
  assert.equal(json.ok, true);
  assert.equal(json.platform, 'windows');
  assert.equal(json.found, true);
  assert.equal(json.state, 'clean');
  assert.equal(json.backupExists, false);
  assert.equal(json.autoRepatchInstalled, false);
});

test('полный цикл на синтетическом PE: install -> идемпотентный install -> uninstall -> restore', () => {
  const fx = makeWinInstall('win-cycle');
  const origBuf = fs.readFileSync(fx.bin);
  const origSha = crypto.createHash('sha256').update(origBuf).digest('hex');

  // install --auto-repatch (дефолт): win-подписи применены, бэкап создан,
  // JSON-состояние ярлыков записано (на Linux ярлыков не найдено — 0).
  const r1 = run(['install', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r1.json.platform, 'windows');
  assert.deepEqual(r1.json.applied, ['win-syn-1', 'win-syn-2']);
  assert.deepEqual(r1.json.already, []);
  assert.equal(r1.json.backupCreated, true);
  assert.equal(r1.json.state, 'patched');
  assert.equal(r1.json.autoRepatch.platform, 'windows');
  assert.equal(r1.json.autoRepatch.shortcuts, 0);
  const statePath = winShortcutStatePath(fx.bin);
  assert.ok(fs.existsSync(statePath), 'JSON-состояние ярлыков создано');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.binPath, fx.bin);
  assert.equal(state.lolkaDir, fx.dir);
  assert.deepEqual(state.shortcuts, []);

  // Бинарник пропатчен побайтово.
  const patched = fs.readFileSync(fx.bin);
  assert.ok(patched.includes(Buffer.from('b0019090', 'hex')), 'сигнатура 1 применена');
  assert.ok(patched.includes(Buffer.from('b2029191', 'hex')), 'сигнатура 2 применена');

  // Повторный install идемпотентен, бэкап не перезаписан.
  const bakBefore = fs.readFileSync(fx.bin + '.lolkaxmod.orig');
  const r2 = run(['install', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(r2.json.applied, []);
  assert.deepEqual(r2.json.already, ['win-syn-1', 'win-syn-2']);
  assert.equal(r2.json.backupCreated, false);
  assert.ok(fs.readFileSync(fx.bin + '.lolkaxmod.orig').equals(bakBefore));

  // status отражает patched + autoRepatchInstalled.
  const st = run(['status', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(st.json.state, 'patched');
  assert.equal(st.json.backupExists, true);
  assert.equal(st.json.autoRepatchInstalled, true);

  // uninstall: откат побайтово, состояние ярлыков удалено.
  const r3 = run(['uninstall', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(r3.code, 0, r3.stderr);
  assert.deepEqual(r3.json.reverted, ['win-syn-1', 'win-syn-2']);
  assert.equal(r3.json.platform, 'windows');
  assert.ok(fs.readFileSync(fx.bin).equals(origBuf), 'uninstall вернул оригинальный PE');
  assert.equal(fs.existsSync(statePath), false, 'состояние ярлыков удалено');
  assert.equal(detectClient(fx.dir, synthPatchesPath).state, 'clean');

  // Повторный install (бэкап уже есть) + restore по SHA-256.
  const r4 = run(['install', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(r4.code, 0, r4.stderr);
  assert.equal(r4.json.backupCreated, false, 'бэкап не перезаписан');
  const r5 = run(['restore', fx.dir, '--system-root', fx.sys], SYNTH_ENV);
  assert.equal(r5.code, 0, r5.stderr);
  assert.equal(r5.json.sha256, origSha);
  assert.ok(fs.readFileSync(fx.bin).equals(origBuf), 'restore вернул оригинальный PE');
});

// --- Windows-ярлыки (моки, проверяемые на Linux) ------------------------------

/** Мок WScript.Shell: in-memory хранилище свойств .lnk + журнал вызовов. */
function makeShortcutMock(initial) {
  const store = { ...initial };
  const calls = [];
  const runner = (spec) => {
    calls.push(spec);
    if (spec.action === 'read') return { ...store[spec.lnkPath] };
    store[spec.lnkPath] = {
      targetPath: spec.targetPath,
      arguments: spec.arguments,
      workingDirectory: spec.workingDirectory,
      iconLocation: spec.iconLocation,
    };
    return { ok: true };
  };
  return { store, calls, runner };
}

test('win-ярлыки: repatch переключает .lnk на обёртку --launch, restore возвращает исходные свойства', () => {
  const base = path.join(root, 'win-lnk');
  const desk = path.join(base, 'Desktop');
  const menu = path.join(base, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Lolka X');
  fs.mkdirSync(desk, { recursive: true });
  fs.mkdirSync(menu, { recursive: true });
  const lnk1 = path.join(desk, 'Lolka X.lnk');
  const lnk2 = path.join(menu, 'lolka x.lnk'); // поиск .lnk без учёта регистра
  fs.writeFileSync(lnk1, Buffer.alloc(8));
  fs.writeFileSync(lnk2, Buffer.alloc(8));

  const appDir = path.join(base, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  const binPath = path.join(appDir, 'LolkaX.exe');
  fs.writeFileSync(binPath, makeSyntheticPEBuf());

  const origProps1 = {
    targetPath: 'C:\\Games\\Lolka X\\LolkaX.exe',
    arguments: '',
    workingDirectory: 'C:\\Games\\Lolka X',
    iconLocation: 'C:\\Games\\Lolka X\\LolkaX.exe,0',
  };
  const origProps2 = {
    targetPath: 'C:\\Games\\Lolka X\\LolkaX.exe',
    arguments: '-verbose',
    workingDirectory: '',
    iconLocation: '',
  };
  const mock = makeShortcutMock({ [lnk1]: origProps1, [lnk2]: origProps2 });

  // Поиск находит оба ярлыка (включая вложенный каталог и другой регистр).
  const found = findWinShortcuts([desk, menu]);
  assert.deepEqual(found.sort(), [lnk1, lnk2].sort());

  const installerExe = 'C:\\Program Files\\LolkaXMod\\LolkaXMod.exe';
  const rep = repatchWinShortcuts({
    binPath,
    lolkaDir: appDir,
    installerExe,
    dirs: [desk, menu],
    runner: mock.runner,
  });
  assert.equal(rep.shortcuts, 2);
  assert.ok(fs.existsSync(rep.statePath));

  // Состояние сохраняет исходные свойства.
  const state = JSON.parse(fs.readFileSync(rep.statePath, 'utf8'));
  assert.equal(state.binPath, binPath);
  assert.equal(state.installerExe, installerExe);
  assert.equal(state.shortcuts.length, 2);
  const byPath = Object.fromEntries(state.shortcuts.map((s) => [s.path, s]));
  assert.equal(byPath[lnk1].targetPath, origProps1.targetPath);
  assert.equal(byPath[lnk1].workingDirectory, origProps1.workingDirectory);
  assert.equal(byPath[lnk2].arguments, origProps2.arguments);

  // Ярлыки переключены на обёртку.
  const expectArgs = winLaunchArguments(appDir);
  assert.equal(expectArgs, `--launch "${appDir}"`);
  assert.equal(mock.store[lnk1].targetPath, installerExe);
  assert.equal(mock.store[lnk1].arguments, expectArgs);
  // Непустой оригинальный WorkingDirectory сохраняется (не подменяется на lolkaDir).
  assert.equal(mock.store[lnk1].workingDirectory, origProps1.workingDirectory);
  assert.equal(mock.store[lnk1].iconLocation, origProps1.iconLocation);
  assert.equal(mock.store[lnk2].targetPath, installerExe);
  assert.equal(mock.store[lnk2].workingDirectory, appDir, 'пустой WorkingDirectory заменён на lolkaDir');

  // restore: исходные свойства восстановлены, состояние удалено.
  const res = restoreWinShortcuts({ binPath, runner: mock.runner });
  assert.equal(res.restored, 2);
  assert.equal(fs.existsSync(res.statePath), false, 'файл состояния удалён');
  assert.deepEqual(mock.store[lnk1], origProps1);
  assert.deepEqual(mock.store[lnk2], origProps2);
});

test('win-ярлыки: restore без состояния — no-op; defaultWinShortcutDirs на не-win32 пуста', () => {
  const binPath = path.join(root, 'win-lnk-nostate', 'LolkaX.exe');
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, makeSyntheticPEBuf());
  const res = restoreWinShortcuts({ binPath, runner: () => ({ ok: true }) });
  assert.equal(res.restored, 0);
  if (process.platform !== 'win32') {
    assert.deepEqual(defaultWinShortcutDirs(), []);
  } else {
    const dirs = defaultWinShortcutDirs();
    assert.ok(dirs.some((d) => d.toLowerCase().includes('desktop')));
    assert.ok(dirs.some((d) => d.toLowerCase().includes('start menu')));
  }
});

test('win-ярлыки: повторный repatchWinShortcuts идемпотентен — оригиналы не затираются', () => {
  const base = path.join(root, 'win-lnk-idem');
  const desk = path.join(base, 'Desktop');
  fs.mkdirSync(desk, { recursive: true });
  const lnk = path.join(desk, 'Lolka X.lnk');
  fs.writeFileSync(lnk, Buffer.alloc(8));
  const appDir = path.join(base, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  const binPath = path.join(appDir, 'LolkaX.exe');
  fs.writeFileSync(binPath, makeSyntheticPEBuf());

  const installerExe = 'C:\\Program Files\\LolkaXMod\\LolkaXMod.exe';
  const origTarget = 'C:\\Games\\Lolka X\\LolkaX.exe';
  const mock = makeShortcutMock({
    [lnk]: {
      targetPath: origTarget,
      arguments: '',
      workingDirectory: 'C:\\Games\\Lolka X',
      iconLocation: '',
    },
  });

  // Первый repatch: ярлык переключён на обёртку, оригинал сохранён.
  const rep1 = repatchWinShortcuts({ binPath, lolkaDir: appDir, installerExe, dirs: [desk], runner: mock.runner });
  assert.equal(rep1.shortcuts, 1);
  assert.equal(mock.store[lnk].targetPath, installerExe);

  // Повторный repatch (эмуляция повторного install): в JSON-состоянии
  // оригинальный TargetPath = LolkaX.exe НЕ затирается installerExe,
  // хотя сам ярлык уже стоит на обёртке.
  const rep2 = repatchWinShortcuts({ binPath, lolkaDir: appDir, installerExe, dirs: [desk], runner: mock.runner });
  assert.equal(rep2.shortcuts, 1);
  const state = JSON.parse(fs.readFileSync(rep2.statePath, 'utf8'));
  assert.equal(state.shortcuts[0].targetPath, origTarget, 'оригинальный TargetPath не затёрт');
  assert.equal(state.shortcuts[0].arguments, '');
  assert.equal(state.shortcuts[0].workingDirectory, 'C:\\Games\\Lolka X');

  // Ярлык уже на обёртке, но состояние потеряно: installerExe/--launch
  // в оригиналы не сохраняются — пишутся пустые (restore очистит аргументы).
  const base2 = path.join(root, 'win-lnk-idem2');
  const desk2 = path.join(base2, 'Desktop');
  fs.mkdirSync(desk2, { recursive: true });
  const lnk2 = path.join(desk2, 'Lolka X.lnk');
  fs.writeFileSync(lnk2, Buffer.alloc(8));
  const appDir2 = path.join(base2, 'app');
  fs.mkdirSync(appDir2, { recursive: true });
  const binPath2 = path.join(appDir2, 'LolkaX.exe');
  fs.writeFileSync(binPath2, makeSyntheticPEBuf());
  const mock2 = makeShortcutMock({
    [lnk2]: {
      targetPath: installerExe,
      arguments: `--launch "${appDir2}"`,
      workingDirectory: appDir2,
      iconLocation: '',
    },
  });
  const rep3 = repatchWinShortcuts({ binPath: binPath2, lolkaDir: appDir2, installerExe, dirs: [desk2], runner: mock2.runner });
  const state3 = JSON.parse(fs.readFileSync(rep3.statePath, 'utf8'));
  assert.equal(state3.shortcuts[0].targetPath, '', 'уже переключённый ярлык не сохраняется как оригинал');
  assert.equal(state3.shortcuts[0].arguments, '');

  // restore возвращает исходный LolkaX.exe и пустые arguments (очистка --launch).
  const res = restoreWinShortcuts({ binPath, runner: mock.runner });
  assert.equal(res.restored, 1);
  assert.equal(mock.store[lnk].targetPath, origTarget);
  assert.equal(mock.store[lnk].arguments, '');
});

test('WIN_PS_SCRIPT: реальные \\n, без param(...), параметры через $env:LOLKAX_SC_*, Arguments безусловно', () => {
  // Склеен реальными перевод строки, а не literal backtick-n.
  assert.ok(WIN_PS_SCRIPT.includes('\n'), 'скрипт склеен через \\n');
  assert.ok(!WIN_PS_SCRIPT.includes('`n'), 'в скрипте нет literal "`n"');
  // Без позиционных param(...) — все 6 значений через env.
  assert.ok(!WIN_PS_SCRIPT.includes('param('), 'нет param(...)');
  for (const v of ['LOLKAX_SC_ACTION', 'LOLKAX_SC_LNK', 'LOLKAX_SC_TARGET', 'LOLKAX_SC_ARGS', 'LOLKAX_SC_WORKDIR', 'LOLKAX_SC_ICON']) {
    assert.ok(WIN_PS_SCRIPT.includes(`$env:${v}`), `скрипт использует $env:${v}`);
  }
  // $s.Arguments присваивается безусловно (без if): restore с "" очищает --launch.
  assert.ok(WIN_PS_SCRIPT.includes('$s.Arguments = $env:LOLKAX_SC_ARGS'));
  assert.ok(!/if\s*\(\$env:LOLKAX_SC_ARGS\)/.test(WIN_PS_SCRIPT), 'Arguments — без обёртки if');
});

// --- runLaunch: все сценарии (инжекция spawnFn) --------------------------------

test('runLaunch clean -> тихий авто-перенакат и запуск LolkaX.exe', () => {
  const fx = makeWinInstall('launch-clean');
  const spawned = [];
  const spawnFn = (bin, args, opts) => spawned.push({ bin, args, opts });
  const res = runLaunch(fx.dir, { patchesPath: synthPatchesPath, systemRoot: fx.sys, spawnFn });
  assert.equal(res.ok, true);
  assert.equal(res.cmd, 'launch');
  assert.equal(res.binPath, fx.bin);
  assert.equal(res.state, 'clean');
  assert.equal(res.repatched, true);
  assert.equal(res.spawned, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, fx.bin);
  assert.equal(spawned[0].opts.cwd, fx.dir);
  // После launch бинарник пропатчен.
  assert.ok(fs.readFileSync(fx.bin).includes(Buffer.from('b0019090', 'hex')));
});

test('runLaunch patched -> прямой запуск без перепатча', () => {
  const fx = makeWinInstall('launch-patched');
  const first = runLaunch(fx.dir, { patchesPath: synthPatchesPath, systemRoot: fx.sys, spawnFn: () => {} });
  assert.equal(first.repatched, true);
  const spawned = [];
  const res = runLaunch(fx.dir, {
    patchesPath: synthPatchesPath,
    systemRoot: fx.sys,
    spawnFn: (bin) => spawned.push(bin),
  });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'patched');
  assert.equal(res.repatched, false);
  assert.equal(res.spawned, true);
  assert.deepEqual(spawned, [fx.bin]);
});

test('runLaunch incompatible -> понятное сообщение и всё равно запуск обычного LolkaX.exe', () => {
  const fx = makeWinInstall('launch-incompat');
  // Подписи, которых нет в бинарнике -> detectClient: incompatible.
  const badPatches = path.join(root, 'bad-patches.json');
  fs.writeFileSync(
    badPatches,
    JSON.stringify({
      schemaVersion: 1,
      platforms: { windows: { subs: [{ id: 'dead', offset: 0, orig: 'deadbeef', patched: 'cafebabe' }] } },
    }),
  );
  const logs = [];
  const spawned = [];
  const res = runLaunch(fx.dir, {
    patchesPath: badPatches,
    spawnFn: (bin) => spawned.push(bin),
    log: (m) => logs.push(m),
  });
  assert.equal(res.ok, true, 'клиент не должен ломаться');
  assert.equal(res.state, 'incompatible');
  assert.equal(res.repatched, false);
  assert.equal(res.spawned, true);
  assert.deepEqual(spawned, [fx.bin]);
  assert.ok(logs.some((m) => /несовместим/i.test(m)), `в логе нет сообщения о несовместимости: ${logs}`);
  // Бинарник не тронут.
  assert.ok(fs.readFileSync(fx.bin).includes(Buffer.from('90909090', 'hex')));
});

test('runLaunch not_found -> ok:false, код NOT_FOUND, запуск не состоялся', () => {
  const dir = path.join(root, 'launch-empty');
  fs.mkdirSync(dir, { recursive: true });
  const res = runLaunch(dir, { patchesPath: synthPatchesPath, spawnFn: () => {} });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NOT_FOUND');
  assert.equal(res.spawned, false);
  assert.match(res.message, /не найден/i);
});

test('CLI launch на синтетическом PE: clean -> репатч + spawn (exit 0)', () => {
  const fx = makeWinInstall('launch-cli');
  const { code, json, stderr } = run(['launch', fx.dir, '--system-root', fx.sys], {
    ...SYNTH_ENV,
    LOLKAX_LAUNCH_DRY_RUN: '1',
  });
  assert.equal(code, 0, stderr);
  assert.equal(json.ok, true);
  assert.equal(json.cmd, 'launch');
  assert.equal(json.state, 'clean');
  assert.equal(json.repatched, true);
  assert.equal(json.spawned, true);
  assert.ok(fs.readFileSync(fx.bin).includes(Buffer.from('b0019090', 'hex')));
});

// --- полный цикл на реальном LolkaX.exe (опционально, LOLKAX_WIN_BIN) ---------

test('полный цикл на реальном LolkaX.exe: install -> idempotent -> uninstall -> restore -> launch', { skip: winSkipReason }, () => {
  const sys = makeSysroot('win-real');
  const dir = path.join(sys, 'Programs', 'Lolka X');
  fs.mkdirSync(dir, { recursive: true });
  // Работаем на временной копии — оригинал в lolka-x-win/ не трогаем.
  const bin = path.join(dir, 'LolkaX.exe');
  fs.copyFileSync(WIN_BIN, bin);
  fs.chmodSync(bin, 0o755);
  const origBuf = fs.readFileSync(bin);
  const origSha = crypto.createHash('sha256').update(origBuf).digest('hex');

  // status: PE-клиент найден, clean, platform windows.
  const st0 = run(['status', dir, '--system-root', sys]);
  assert.equal(st0.code, 0, st0.stderr);
  assert.equal(st0.json.platform, 'windows');
  assert.equal(st0.json.found, true);
  assert.equal(st0.json.state, 'clean');
  assert.match(st0.json.version ?? '', /^\d+\.\d+\.\d+/);

  // install --auto-repatch (дефолт): все win-подписи применены.
  const r1 = run(['install', dir, '--system-root', sys]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.deepEqual(r1.json.applied, winSubIds);
  assert.equal(r1.json.backupCreated, true);
  assert.equal(r1.json.state, 'patched');
  assert.ok(fs.existsSync(winShortcutStatePath(bin)));

  // Идемпотентность.
  const r2 = run(['install', dir, '--system-root', sys]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(r2.json.applied, []);
  assert.equal(r2.json.backupCreated, false);

  // status: patched.
  const st1 = run(['status', dir, '--system-root', sys]);
  assert.equal(st1.json.state, 'patched');
  assert.equal(st1.json.backupExists, true);

  // uninstall: откат побайтово к оригиналу.
  const r3 = run(['uninstall', dir, '--system-root', sys]);
  assert.equal(r3.code, 0, r3.stderr);
  assert.deepEqual(r3.json.reverted, winSubIds);
  assert.ok(fs.readFileSync(bin).equals(origBuf), 'uninstall вернул оригинальный LolkaX.exe');
  assert.equal(fs.existsSync(winShortcutStatePath(bin)), false);

  // install снова + restore по SHA-256.
  const r4 = run(['install', dir, '--system-root', sys]);
  assert.equal(r4.code, 0, r4.stderr);
  assert.equal(r4.json.backupCreated, false, 'бэкап — нетронутый оригинал');
  const r5 = run(['restore', dir, '--system-root', sys]);
  assert.equal(r5.code, 0, r5.stderr);
  assert.equal(r5.json.sha256, origSha);
  assert.ok(fs.readFileSync(bin).equals(origBuf), 'restore вернул оригинальный LolkaX.exe');

  // launch: clean -> тихий репатч + spawn.
  const r6 = run(['launch', dir, '--system-root', sys]);
  assert.equal(r6.code, 0, r6.stderr);
  assert.equal(r6.json.ok, true);
  assert.equal(r6.json.repatched, true);
  assert.equal(r6.json.spawned, true);
});