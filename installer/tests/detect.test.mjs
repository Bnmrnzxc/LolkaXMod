// Тесты детекции клиента Lolka X (B1).
// Запуск: node --test tests/detect.test.mjs
//
// Фикстуры строятся вокруг чистой копии бинарника Lolka X
// (переменная окружения LOLKAX_CLEAN_BIN). Подписи — реальный patches.json.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { detectClient, readPeVersion, findBinPath, defaultBinPath, findDefaultWinBinPath, winCandidateDirs } from '../src/detect.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER_DIR = path.resolve(HERE, '..');
const REPO_DIR = path.resolve(INSTALLER_DIR, '..');
const PATCHES_PATH = path.join(REPO_DIR, 'patches.json');
const CLEAN_BIN = process.env.LOLKAX_CLEAN_BIN ?? '';

const cleanAvailable = Boolean(CLEAN_BIN) && fs.existsSync(CLEAN_BIN) && fs.existsSync(PATCHES_PATH);
const skipReason = cleanAvailable
  ? false
  : 'чистый бинарник не задан (передайте LOLKAX_CLEAN_BIN=/path/to/clean/lolka-x)';

// Фикстуры в TMPDIR (scratch), удаляются после прогона.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lolkax-b1-'));

function makeInstallDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  return { dir, bin: path.join(dir, 'bin', 'lolka-x') };
}

const subsDoc = JSON.parse(fs.readFileSync(PATCHES_PATH, 'utf8'));
const allSubIds = subsDoc.platforms.linux.subs.map((s) => s.id);

/** Копирует чистый бинарник и применяет указанные sub'ы (первое вхождение orig). */
function makePatchedCopy(name, subIds) {
  const fx = makeInstallDir(name);
  fs.copyFileSync(cleanAvailable ? CLEAN_BIN : SLEEP_BIN, fx.bin);
  const buf = fs.readFileSync(fx.bin);
  for (const id of subIds) {
    const sub = subsDoc.platforms.linux.subs.find((s) => s.id === id);
    assert.ok(sub, `неизвестный id подписи: ${id}`);
    const orig = Buffer.from(sub.orig, 'hex');
    const patched = Buffer.from(sub.patched, 'hex');
    const idx = buf.indexOf(orig);
    assert.notEqual(idx, -1, `orig не найден в чистой копии: ${sub.id}`);
    patched.copy(buf, idx);
  }
  fs.writeFileSync(fx.bin, buf);
  return fx;
}

let clean, patched, partial;
if (cleanAvailable) {
  clean = makeInstallDir('clean');
  fs.copyFileSync(CLEAN_BIN, clean.bin);
  fs.chmodSync(clean.bin, 0o755);
  patched = makePatchedCopy('patched', allSubIds);
  partial = makePatchedCopy('partial', allSubIds.slice(0, 3));
}
const empty = makeInstallDir('empty'); // без бинарника
const fake = makeInstallDir('fake'); // мусорный бинарник без подписей
fs.writeFileSync(fake.bin, Buffer.alloc(4096, 0x41));

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('чистая копия 2.0.65: found, version, state=clean', { skip: skipReason }, () => {
  const before = crypto.createHash('sha256').update(fs.readFileSync(clean.bin)).digest('hex');
  const r = detectClient(clean.dir, PATCHES_PATH);
  const after = crypto.createHash('sha256').update(fs.readFileSync(clean.bin)).digest('hex');

  assert.equal(r.found, true);
  assert.equal(r.binPath, clean.bin);
  assert.match(r.version ?? '', /^\d+\.\d+\.\d+$/);
  assert.equal(r.state, 'clean');
  assert.equal(r.matchedCount, 0);
  assert.equal(r.totalCount, allSubIds.length);
  assert.equal(r.totalCount, 5);
  assert.equal(r.running, false);
  assert.equal(before, after, 'детекция не должна изменять бинарник');
});

test('пропатченная копия: state=patched, matched=5', { skip: skipReason }, () => {
  const r = detectClient(patched.dir, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.state, 'patched');
  assert.equal(r.matchedCount, 5);
  assert.equal(r.totalCount, 5);
  assert.match(r.version ?? '', /^\d+\.\d+\.\d+$/, 'патчи не затрагивают строку версии');
});

test('частично пропатченная копия (3/5): state=partial', { skip: skipReason }, () => {
  const r = detectClient(partial.dir, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.state, 'partial');
  assert.equal(r.matchedCount, 3);
  assert.equal(r.totalCount, 5);
});

test('пустая папка: state=not_found', () => {
  const r = detectClient(empty.dir, PATCHES_PATH);
  assert.equal(r.found, false);
  assert.equal(r.binPath, null);
  assert.equal(r.version, null);
  assert.equal(r.state, 'not_found');
  assert.equal(r.matchedCount, 0);
  assert.equal(r.running, false);
});

test('мусорный бинарник без подписей: state=incompatible', () => {
  const r = detectClient(fake.dir, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.state, 'incompatible');
  assert.equal(r.version, null);
  assert.equal(r.matchedCount, 0);
  assert.equal(r.totalCount, 5);
});

test('отсутствующий patches.json: totalCount=0, state=incompatible', { skip: skipReason }, () => {
  const r = detectClient(clean.dir, path.join(root, 'no-such-patches.json'));
  assert.equal(r.found, true);
  assert.equal(r.totalCount, 0);
  assert.equal(r.matchedCount, 0);
  // Ревью B1: пустой/отсутствующий patches.json больше не означает 'clean'.
  assert.equal(r.state, 'incompatible');
});

test('patches.json с пустым subs: state=incompatible', { skip: skipReason }, () => {
  const emptyPatches = path.join(root, 'patches-empty.json');
  fs.writeFileSync(
    emptyPatches,
    JSON.stringify({ schemaVersion: 1, platforms: { linux: { name: 'x', subs: [] }, windows: { subs: [] } } }),
  );
  const r = detectClient(clean.dir, emptyPatches);
  assert.equal(r.found, true);
  assert.equal(r.totalCount, 0);
  assert.equal(r.state, 'incompatible');
});

test('дублирование orig-сигнатуры (> 1): state=incompatible', { skip: skipReason }, () => {
  const fx = makeInstallDir('dup');
  fs.copyFileSync(cleanAvailable ? CLEAN_BIN : SLEEP_BIN, fx.bin);
  const sub = subsDoc.platforms.linux.subs[0];
  const orig = Buffer.from(sub.orig, 'hex');
  // Вторая копия orig в конец бинарника: nOrig=2 -> неоднозначная сигнатура.
  const buf = Buffer.concat([fs.readFileSync(fx.bin), orig]);
  fs.writeFileSync(fx.bin, buf);
  const r = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(r.state, 'incompatible');
  assert.equal(r.matchedCount, 0);
});

test('одновременное присутствие orig и patched: state=incompatible', { skip: skipReason }, () => {
  const fx = makePatchedCopy('bothstates', [allSubIds[0]]);
  const sub = subsDoc.platforms.linux.subs[0];
  const orig = Buffer.from(sub.orig, 'hex');
  // В конец пропатченного бинарника дописываем orig того же sub'а:
  // nOrig=1 и nPatch=1 одновременно -> incompatible.
  const buf = Buffer.concat([fs.readFileSync(fx.bin), orig]);
  fs.writeFileSync(fx.bin, buf);
  const r = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(r.state, 'incompatible');
});

// --- isRunning: точные пути argv[0] / /proc/<pid>/exe, пропуск собственного pid ---
// Исполняемая фикстура — сам runFx.bin: копия /usr/bin/sleep с именем lolka-x.
// Тогда argv[0] и /proc/<pid>/exe процесса точно совпадают с binPath/binReal
// (сравнение точных путей, ревью B2 #4).

const SLEEP_BIN = '/usr/bin/sleep';
const hasPosixSleep = process.platform === 'linux' && fs.existsSync(SLEEP_BIN);
const posixSleepSkip = hasPosixSleep ? false : 'требуется Linux /usr/bin/sleep';

let runFx = null;
let otherBin = null;
if (hasPosixSleep) {
  runFx = makeInstallDir('runtest');
  fs.copyFileSync(SLEEP_BIN, runFx.bin);
  fs.chmodSync(runFx.bin, 0o755);

  const otherDir = path.join(root, 'otherbin');
  fs.mkdirSync(otherDir, { recursive: true });
  otherBin = path.join(otherDir, 'lolka-x-other');
  fs.copyFileSync(SLEEP_BIN, otherBin);
  fs.chmodSync(otherBin, 0o755);
}

let runChild = null;
test.after(() => {
  if (runChild) runChild.kill();
});

test('isRunning: процесс с argv[0]=lolka-x распознаётся', { skip: posixSleepSkip }, async () => {
  const { spawn } = await import('node:child_process');
  // argv[0] процесса = точный путь runFx.bin === binPath детекции.
  runChild = spawn(runFx.bin, ['8'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 500));
  const r = detectClient(runFx.dir, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.running, true, 'запущенный бинарник с именем lolka-x должен определяться');
  runChild.kill();
  runChild = null;
});

test('isRunning: процесс с другим именем argv[0] не считается запущенным клиентом', { skip: posixSleepSkip }, async () => {
  const { spawn } = await import('node:child_process');
  // Установка с настоящей чистой копией lolka-x, но запущен процесс
  // с argv[0]=lolka-x-other: basename и exe не совпадают -> running=false.
  const fx = makeInstallDir('negrun');
  fs.copyFileSync(cleanAvailable ? CLEAN_BIN : SLEEP_BIN, fx.bin);
  fs.chmodSync(fx.bin, 0o755);
  const child = spawn(otherBin, ['8'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 500));
  try {
    const r = detectClient(fx.dir, PATCHES_PATH);
    assert.equal(r.found, true);
    assert.equal(r.running, false, 'argv[0]=lolka-x-other не должен считаться запущенным lolka-x');
  } finally {
    child.kill();
  }
});

// --- C2a: Windows (PE32+ LolkaX.exe) ---
// Синтетическая мини-PE фикстура: DOS header + PE header + одна секция
// .rsrc с VS_FIXEDFILEINFO + хвост с orig-сигнатурами windows- subs.
// Работает в CI без локальных путей хоста; реальные LolkaX.exe — опционально
// через LOLKAX_WIN_BIN.

const winSubs = subsDoc.platforms.windows.subs;
const WIN_BIN_ENV = process.env.LOLKAX_WIN_BIN ?? '';
const winBinAvailable = Boolean(WIN_BIN_ENV) && fs.existsSync(WIN_BIN_ENV) && fs.existsSync(PATCHES_PATH);
const winSkipReason = winBinAvailable
  ? false
  : 'реальный LolkaX.exe не задан (передайте LOLKAX_WIN_BIN=/path/to/LolkaX.exe)';

/**
 * Синтетический мини-PE: MZ -> PE header (1 секция, SizeOfOptionalHeader=240)
 * -> .rsrc (VS_FIXEDFILEINFO) -> хвост с orig-сигнатурами указанных sub'ов.
 */
function buildMiniPe(subIds, { major = 2, minor = 0, patch = 68, build = 0 } = {}) {
  const peOff = 0x80;
  const sizeOpt = 240;
  const secOff = peOff + 24 + sizeOpt;
  const rsrcPtr = secOff + 40;

  // VS_FIXEDFILEINFO: сигнатура 0xFEEF04BD + strucVersion + VersionMS/LS.
  const ffi = Buffer.alloc(52);
  ffi.writeUInt32LE(0xfeef04bd, 0); // VS_FIXEDFILEINFO: байты bd 04 ef fe
  ffi.writeUInt32LE(0x00010000, 4);
  ffi.writeUInt32LE(((major << 16) | minor) >>> 0, 8);
  ffi.writeUInt32LE(((patch << 16) | build) >>> 0, 12);
  const rsrc = Buffer.concat([ffi, Buffer.alloc(48, 0)]);

  const tails = subIds.map((id) => {
    const sub = winSubs.find((s) => s.id === id);
    assert.ok(sub, `неизвестный windows id подписи: ${id}`);
    return Buffer.from(sub.orig, 'hex');
  });
  const tail = Buffer.concat(tails);

  const img = Buffer.alloc(rsrcPtr + rsrc.length + tail.length);
  img.write('MZ', 0);
  img.writeUInt32LE(peOff, 0x3c);
  img.write('PE\0\0', peOff);
  img.writeUInt16LE(0x8664, peOff + 4); // Machine: AMD64
  img.writeUInt16LE(1, peOff + 6); // NumberOfSections
  img.writeUInt16LE(sizeOpt, peOff + 20); // SizeOfOptionalHeader
  img.write('.rsrc\0\0\0', secOff);
  img.writeUInt32LE(rsrc.length, secOff + 8); // VirtualSize
  img.writeUInt32LE(0x1000, secOff + 12); // VirtualAddress
  img.writeUInt32LE(rsrc.length, secOff + 16); // SizeOfRawData
  img.writeUInt32LE(rsrcPtr, secOff + 20); // PointerToRawData
  rsrc.copy(img, rsrcPtr);
  tail.copy(img, rsrcPtr + rsrc.length);
  return img;
}

/** Каталог установки с LolkaX.exe (синтетический PE + заданные sub'ы). */
function makeWinInstallDir(name, subIds, opts) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'LolkaX.exe');
  fs.writeFileSync(bin, buildMiniPe(subIds, opts));
  return { dir, bin };
}

const allWinIds = winSubs.map((s) => s.id);

test('readPeVersion: синтетическая мини-PE -> "2.0.68"', () => {
  const fx = makeWinInstallDir('pever', []);
  assert.equal(readPeVersion(fx.bin), '2.0.68');
});

test('readPeVersion: build != 0 -> "1.2.3.4"', () => {
  const fx = makeWinInstallDir('pever4', [], { major: 1, minor: 2, patch: 3, build: 4 });
  assert.equal(readPeVersion(fx.bin), '1.2.3.4');
});

test('readPeVersion: не-PE файл -> null', () => {
  const fx = makeInstallDir('notpe');
  fs.writeFileSync(fx.bin, Buffer.alloc(4096, 0x41));
  assert.equal(readPeVersion(fx.bin), null);
});

test('detectClient: синтетический LolkaX.exe (чистый): state=clean, version=2.0.68, totalCount=5', () => {
  const fx = makeWinInstallDir('winclean', allWinIds);
  const r = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.binPath, fx.bin);
  assert.equal(r.version, '2.0.68');
  assert.equal(r.state, 'clean');
  assert.equal(r.matchedCount, 0);
  assert.equal(r.totalCount, 5);
  assert.equal(r.running, false);
});

test('detectClient: синтетический пропатченный LolkaX.exe: state=patched, matched=5', () => {
  const fx = makeWinInstallDir('winpatched', allWinIds);
  // Применяем все 5 patched-сигнатур на месте orig (как patch-lolkax.py).
  // В обратном порядке хвоста: tier-0x234 длиннее orig на 2 байта и затирал бы
  // начало следующей sig, если патчить по порядку.
  const buf = fs.readFileSync(fx.bin);
  for (const sub of [...winSubs].reverse()) {
    const idx = buf.indexOf(Buffer.from(sub.orig, 'hex'));
    assert.notEqual(idx, -1, `orig не найден: ${sub.id}`);
    Buffer.from(sub.patched, 'hex').copy(buf, idx);
  }
  fs.writeFileSync(fx.bin, buf);
  const r = detectClient(fx.dir, PATCHES_PATH);
  assert.equal(r.state, 'patched');
  assert.equal(r.matchedCount, 5);
  assert.equal(r.totalCount, 5);
  assert.equal(r.version, '2.0.68', 'патчи не затрагивают ресурс версии');
});

test('detectClient: ручной выбор файла LolkaX.exe (не каталога) на любой ОС', () => {
  const fx = makeWinInstallDir('winfile', allWinIds);
  assert.equal(findBinPath(fx.bin), fx.bin);
  const r = detectClient(fx.bin, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.binPath, fx.bin);
  assert.equal(r.state, 'clean');
  assert.equal(r.version, '2.0.68');
});

test('defaultBinPath: linux -> /opt/lolka-x/bin/lolka-x', { skip: process.platform === 'win32' }, () => {
  assert.equal(defaultBinPath(), '/opt/lolka-x/bin/lolka-x');
});

test('findDefaultWinBinPath: находит %LOCALAPPDATA%\\Programs\\lolka\\LolkaX.exe и не вызывает реестр', () => {
  const local = path.join(root, 'win-local-default');
  const lolkaDir = path.join(local, 'Programs', 'lolka');
  fs.mkdirSync(lolkaDir, { recursive: true });
  const bin = path.join(lolkaDir, 'LolkaX.exe');
  fs.writeFileSync(bin, buildMiniPe(allWinIds));

  let regCalled = false;
  const found = findDefaultWinBinPath({
    env: { LOCALAPPDATA: local, APPDATA: path.join(root, 'win-roaming-empty') },
    homedir: root,
    readRegistry: () => {
      regCalled = true;
      return null;
    },
  });
  assert.equal(found, bin);
  assert.equal(regCalled, false);
});

test('findDefaultWinBinPath: находит в %APPDATA%\\lolka при пустом LOCALAPPDATA', () => {
  const local = path.join(root, 'win-local-empty');
  const roaming = path.join(root, 'win-roaming-hit');
  const lolkaDir = path.join(roaming, 'lolka');
  fs.mkdirSync(lolkaDir, { recursive: true });
  const bin = path.join(lolkaDir, 'LolkaX.exe');
  fs.writeFileSync(bin, buildMiniPe(allWinIds));

  const found = findDefaultWinBinPath({
    env: { LOCALAPPDATA: local, APPDATA: roaming },
    homedir: root,
    readRegistry: () => null,
  });
  assert.equal(found, bin);
});

test('findDefaultWinBinPath: fallback на InstallLocation из реестра для кастомного пути', () => {
  const customDir = path.join(root, 'custom-drive-lolka');
  fs.mkdirSync(customDir, { recursive: true });
  const bin = path.join(customDir, 'LolkaX.exe');
  fs.writeFileSync(bin, buildMiniPe(allWinIds));

  const found = findDefaultWinBinPath({
    env: { LOCALAPPDATA: path.join(root, 'no-local'), APPDATA: path.join(root, 'no-roaming') },
    homedir: root,
    readRegistry: () => customDir,
  });
  assert.equal(found, bin);
});

test('findDefaultWinBinPath: если ничего не найдено — fallback Programs/lolka/LolkaX.exe', () => {
  const local = path.join(root, 'win-none');
  const found = findDefaultWinBinPath({
    env: { LOCALAPPDATA: local, APPDATA: path.join(root, 'win-none-roaming') },
    homedir: root,
    readRegistry: () => null,
  });
  assert.equal(found, path.join(local, 'Programs', 'lolka', 'LolkaX.exe'));
  assert.equal(winCandidateDirs({ LOCALAPPDATA: local, APPDATA: local }, root)[0], path.join(local, 'Programs', 'lolka'));
});

test('LOLKAX_WIN_BIN: реальный LolkaX.exe — версия из PE, state=clean, totalCount=5', { skip: winSkipReason }, () => {
  const dir = path.join(root, 'winreal');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'LolkaX.exe');
  fs.copyFileSync(WIN_BIN_ENV, bin);

  const r = detectClient(dir, PATCHES_PATH);
  assert.equal(r.found, true);
  assert.equal(r.binPath, bin);
  assert.equal(r.totalCount, 5);
  assert.equal(r.state, 'clean', 'чистый бинарник: все 5 подписей в orig-состоянии');
  assert.equal(r.matchedCount, 0);

  // Версия сверяется с ожидаемой по пути (2.0.68 / 2.0.49) и с readPeVersion.
  const peVer = readPeVersion(bin);
  assert.equal(r.version, peVer);
  assert.match(r.version ?? '', /^\d+\.\d+\.\d+$/);
  if (WIN_BIN_ENV.includes('extracted-2.0.68')) assert.equal(r.version, '2.0.68');
  else if (WIN_BIN_ENV.includes('/extracted/')) assert.equal(r.version, '2.0.49');
});
