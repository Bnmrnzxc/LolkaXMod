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
import { detectClient } from '../src/detect.mjs';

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
const runFx = makeInstallDir('runtest');
fs.copyFileSync(SLEEP_BIN, runFx.bin);
fs.chmodSync(runFx.bin, 0o755);

const otherDir = path.join(root, 'otherbin');
fs.mkdirSync(otherDir, { recursive: true });
const otherBin = path.join(otherDir, 'lolka-x-other');
fs.copyFileSync(SLEEP_BIN, otherBin);
fs.chmodSync(otherBin, 0o755);

let runChild = null;
test.after(() => {
  if (runChild) runChild.kill();
});

test('isRunning: процесс с argv[0]=lolka-x распознаётся', async () => {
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

test('isRunning: процесс с другим именем argv[0] не считается запущенным клиентом', async () => {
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
