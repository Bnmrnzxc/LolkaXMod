// backend.mjs — Node.js backend патчера LolkaXMod (B2). Без Python-зависимости
// для самого установщика: apply.py нужен только как standalone-скрипт для
// хуков пакетных менеджеров.
//
// CLI:
//   node backend.mjs status    <dir> [--system-root <root>]
//   node backend.mjs install   <dir> [--system-root <root>] [--auto-repatch|--no-auto-repatch]
//   node backend.mjs uninstall <dir> [--system-root <root>]
//   node backend.mjs restore   <dir> [--system-root <root>]
//   node backend.mjs launch    <dir> [--system-root <root>]
//
// stdout — чистый JSON (одна строка), диагностика — stderr.
// Коды выхода: 0 — успех; 2 — NO_BACKUP; 1 — прочие ошибки.
//
// GUI запускает backend через pkexec (см. pkexec.mjs) от root:
//   pkexec env ELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ASAR=1 <execPath> <backend.mjs> <cmd> <dir> ...
// На win32 pkexec не используется — backend запускается напрямую.
//
// Платформа бинарника (linux ELF / windows PE) определяется по magic-байтам
// (detectPlatformBuf), а не по ОС хоста: подписи из patches.json выбираются
// по платформе бинарника. Бэкап: <binPath>.lolkaxmod.orig + .sha256.
// Существующий бэкап — нетронутый оригинал; при повторной установке не перезаписывается.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectClient, detectPlatformBuf, findBinPath, defaultBinPath } from './detect.mjs';
import {
  libDir,
  applyPyPath,
  libPatchesPath,
  pacmanHookPath,
  aptConfPath,
  installHooks,
  removeHooks,
  hookStatus,
  repatchWinShortcuts,
  restoreWinShortcuts,
  winShortcutStatePath,
} from './hooks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER_DIR = path.resolve(__dirname, '..');

/**
 * B4 (ревью B3 #4): резолвинг ресурсов для dev и упакованной сборки.
 * dev: backend.mjs в installer/src/, apply.py в installer/resources/,
 *      patches.json в корне lolka-x-bin.
 * Packaged (AppImage/deb): backend.mjs, detect.mjs, hooks.mjs, patches.json
 *      и lolkaxmod-hook-apply.py лежат рядом в process.resourcesPath
 *      (extraResources) — относительные импорты ./detect.mjs и ./hooks.mjs
 *      работают при ELECTRON_NO_ASAR=1.
 */
function firstExisting(...candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return candidates[candidates.length - 1];
}

const APPLY_PY_SRC = firstExisting(
  process.resourcesPath ? path.join(process.resourcesPath, 'lolkaxmod-hook-apply.py') : null,
  path.join(__dirname, 'lolkaxmod-hook-apply.py'),
  path.join(INSTALLER_DIR, 'resources', 'lolkaxmod-hook-apply.py'),
);
const REPO_PATCHES = firstExisting(
  process.resourcesPath ? path.join(process.resourcesPath, 'patches.json') : null,
  path.join(__dirname, 'patches.json'),
  path.resolve(INSTALLER_DIR, '..', 'patches.json'),
);

const BACKUP_SUFFIX = '.lolkaxmod.orig';
export const EXIT_NO_BACKUP = 2;

export function resolvePatchesPath() {
  return process.env.LOLKAX_PATCHES ? path.resolve(process.env.LOLKAX_PATCHES) : REPO_PATCHES;
}

export function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function backupPathFor(binPath) {
  return binPath + BACKUP_SUFFIX;
}

export function backupShaPathFor(binPath) {
  return backupPathFor(binPath) + '.sha256';
}

export class BackendError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

function countAll(haystack, needle) {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return count;
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * Безопасность цели (cross-platform-0.6.0.md §3):
 * - бинарник существует и не является symlink;
 * - ни бинарник, ни каталоги до systemRoot не world-writable (mode & 0o002);
 * - под root все компоненты должны принадлежать root:root.
 */
export function assertSafeTarget(binPath, systemRoot = '/') {
  const st = lstatOrNull(binPath);
  if (!st) throw new BackendError('NOT_FOUND', `бинарник не найден: ${binPath}`);
  if (st.isSymbolicLink()) {
    throw new BackendError('UNSAFE_TARGET', `цель — symlink: ${binPath}`);
  }
  // На win32 mode-биты не отражают права Windows (fs возвращает 0o666/0o777) —
  // world-writable-проверка имеет смысл только на POSIX.
  if (process.platform !== 'win32' && st.mode & 0o002) {
    throw new BackendError('UNSAFE_TARGET', `цель world-writable (mode ${(st.mode & 0o777).toString(8)}): ${binPath}`);
  }
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot && st.uid !== 0) {
    throw new BackendError('UNSAFE_TARGET', `бинарник не принадлежит root: ${binPath}`);
  }

  const root = path.resolve(systemRoot);
  let dir = path.dirname(path.resolve(binPath));
  for (;;) {
    const dst = lstatOrNull(dir);
    if (!dst) throw new BackendError('UNSAFE_TARGET', `каталог не существует: ${dir}`);
    if (dst.isSymbolicLink()) throw new BackendError('UNSAFE_TARGET', `каталог — symlink: ${dir}`);
    if (process.platform !== 'win32' && dst.mode & 0o002) {
      throw new BackendError('UNSAFE_TARGET', `каталог world-writable (mode ${(dst.mode & 0o777).toString(8)}): ${dir}`);
    }
    if (isRoot && dst.uid !== 0) {
      throw new BackendError('UNSAFE_TARGET', `каталог не принадлежит root: ${dir}`);
    }
    if (dir === root || dir === path.dirname(dir)) break;
    dir = path.dirname(dir);
  }
}

/** Атомарная запись: tmp-файл рядом + rename. */
function writeFileAtomic(target, buf, mode) {
  const tmp = `${target}.lolkaxmod-tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  if (mode !== undefined) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, target);
}

export function loadSubs(patchesPath, platform = 'linux') {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(patchesPath, 'utf8'));
  } catch (err) {
    throw new BackendError('NO_PATCHES', `не удалось прочитать patches.json (${patchesPath}): ${err.message}`);
  }
  const subs = doc?.platforms?.[platform]?.subs;
  if (!Array.isArray(subs) || subs.length === 0) {
    throw new BackendError('NO_PATCHES', `в patches.json нет подписей для платформы '${platform}'`);
  }
  return subs;
}

/** Платформа бинарника по magic-байтам ('linux' | 'windows') или null. */
export function platformOfBin(binPath) {
  const fd = fs.openSync(binPath, 'r');
  try {
    const head = Buffer.alloc(4);
    const n = fs.readSync(fd, head, 0, 4, 0);
    return n >= 2 ? detectPlatformBuf(head.subarray(0, n)) : null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Применяет все subs к buf. Идемпотентно:
 * - (nOrig===1, nPatch===0) — замена;
 * - (nPatched===1, nOrig===0) — уже пропатчено, пропуск;
 * - иначе — BackendError('INCOMPATIBLE').
 * Возвращает { buf, applied: [id], already: [id] }.
 */
export function applySubs(buf, subs) {
  const out = Buffer.from(buf);
  const applied = [];
  const already = [];
  for (const sub of subs) {
    const orig = Buffer.from(sub.orig, 'hex');
    const patched = Buffer.from(sub.patched, 'hex');
    const nOrig = countAll(out, orig);
    const nPatch = countAll(out, patched);
    if (nOrig === 1 && nPatch === 0) {
      patched.copy(out, out.indexOf(orig));
      applied.push(sub.id);
    } else if (nPatch === 1 && nOrig === 0) {
      already.push(sub.id);
    } else {
      throw new BackendError(
        'INCOMPATIBLE',
        `сигнатура "${sub.id}" неоднозначна (nOrig=${nOrig}, nPatch=${nPatch}): ожидалось ровно одно из состояний с count=1`,
      );
    }
  }
  return { buf: out, applied, already };
}

function doStatus(installDir, patchesPath, systemRoot) {
  const det = detectClient(installDir, patchesPath);
  const binPath = det.binPath;
  const backupExists = Boolean(
    binPath && fs.existsSync(backupPathFor(binPath)) && fs.existsSync(backupShaPathFor(binPath)),
  );
  // Платформа бинарника — по magic-байтам (detect.mjs), а не по ОС хоста.
  const platform = binPath ? platformOfBin(binPath) : null;
  // autoRepatch: linux — lib dir + apply.py + patches.json; windows — JSON-состояние ярлыков.
  const autoRepatchInstalled =
    platform === 'windows'
      ? Boolean(binPath && fs.existsSync(winShortcutStatePath(binPath)))
      : fs.existsSync(libDir(systemRoot)) &&
        fs.existsSync(applyPyPath(systemRoot)) &&
        fs.existsSync(libPatchesPath(systemRoot));
  return {
    ok: true,
    cmd: 'status',
    platform,
    ...det,
    backupExists,
    autoRepatchInstalled,
    hook: hookStatus(systemRoot).kind,
  };
}

function doInstall(installDir, patchesPath, systemRoot, autoRepatch, opts = {}) {
  const det = detectClient(installDir, patchesPath);
  if (!det.found) throw new BackendError('NOT_FOUND', `клиент не найден в ${installDir}`);
  if (det.running) {
    throw new BackendError('CLIENT_RUNNING', `клиент запущен (${det.binPath}) — закройте его и повторите`);
  }
  assertSafeTarget(det.binPath, systemRoot);
  if (det.state === 'incompatible') {
    throw new BackendError(
      'INCOMPATIBLE',
      `сборка Lolka X несовместима с patches.json (version=${det.version ?? 'неизвестна'}) — ничего не записано`,
    );
  }

  const binPath = det.binPath;
  // Платформа бинарника по magic-байтам: linux (ELF) -> linux-подписи,
  // windows (PE/MZ) -> win-подписи. Работает и на Linux-хосте (тесты).
  const platform = platformOfBin(binPath);
  if (!platform) {
    throw new BackendError('INCOMPATIBLE', `неизвестный формат бинарника (нет ELF/MZ-магии): ${binPath}`);
  }
  const subs = loadSubs(patchesPath, platform);
  const bakPath = backupPathFor(binPath);
  const shaPath = backupShaPathFor(binPath);
  const originalBuf = fs.readFileSync(binPath);

  // Бэкап только из чистого состояния; существующий бэкап — нетронутый оригинал.
  let backupCreated = false;
  if (det.state === 'clean' && (!fs.existsSync(bakPath) || !fs.existsSync(shaPath))) {
    const tmp = `${bakPath}.tmp-${process.pid}`;
    fs.copyFileSync(binPath, tmp);
    fs.writeFileSync(shaPath, `${sha256Buf(originalBuf)}\n`);
    fs.renameSync(tmp, bakPath);
    backupCreated = true;
  }

  // Применение подписей (идемпотентно) + атомарная запись.
  const { buf, applied, already } = applySubs(originalBuf, subs);
  const st = fs.lstatSync(binPath);
  if (applied.length > 0) {
    writeFileAtomic(binPath, buf, st.mode & 0o777);
  }

  // Авто-перенакат. Windows (PE): переключение ярлыков «Lolka X» на обёртку
  // "<installerExe>" --launch "<lolkaDir>" + JSON-состояние с исходными
  // свойствами. Linux (ELF): lib dir + копия patches.json + apply.py + хуки ПМ.
  let autoRepatchInfo = null;
  if (autoRepatch) {
    if (platform === 'windows') {
      const lolkaDir = path.dirname(binPath);
      const installerExe = opts.installerExe ?? process.execPath;
      const rep = repatchWinShortcuts({
        binPath,
        lolkaDir,
        installerExe,
        dirs: opts.shortcutDirs,
        runner: opts.runner,
      });
      autoRepatchInfo = {
        enabled: true,
        platform: 'windows',
        shortcuts: rep.shortcuts,
        statePath: rep.statePath,
        installerExe,
      };
    } else {
      const ld = libDir(systemRoot);
      fs.mkdirSync(ld, { recursive: true, mode: 0o755 });
      const hooks = installHooks(systemRoot);
      fs.copyFileSync(patchesPath, libPatchesPath(systemRoot));
      fs.copyFileSync(APPLY_PY_SRC, applyPyPath(systemRoot));
      fs.chmodSync(applyPyPath(systemRoot), 0o755);
      // root:root под root; при non-root --system-root — обычные права.
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        const targets = [
          ld,
          applyPyPath(systemRoot),
          libPatchesPath(systemRoot),
          ...(hooks.includes('pacman') ? [pacmanHookPath(systemRoot)] : []),
          ...(hooks.includes('apt') ? [aptConfPath(systemRoot)] : []),
        ];
        for (const p of targets) {
          try {
            fs.chownSync(p, 0, 0);
          } catch {
            // нет прав — оставляем как есть
          }
        }
      }
      autoRepatchInfo = { enabled: true, platform: 'linux', libDir: ld, hooks };
    }
  }

  return {
    ok: true,
    cmd: 'install',
    binPath,
    platform,
    backupCreated,
    backupExists: fs.existsSync(bakPath),
    applied,
    already,
    state: 'patched',
    autoRepatch: autoRepatchInfo,
  };
}

function doUninstall(installDir, patchesPath, systemRoot, opts = {}) {
  const det = detectClient(installDir, patchesPath);
  if (!det.found) throw new BackendError('NOT_FOUND', `клиент не найден в ${installDir}`);
  if (det.running) {
    throw new BackendError('CLIENT_RUNNING', `клиент запущен (${det.binPath}) — закройте его и повторите`);
  }
  assertSafeTarget(det.binPath, systemRoot);
  if (det.state === 'incompatible') {
    throw new BackendError('INCOMPATIBLE', 'несовместимая сборка — откатить подписи невозможно');
  }

  const binPath = det.binPath;
  const platform = platformOfBin(binPath);
  const subs = loadSubs(patchesPath, platform ?? 'linux');
  const st = fs.lstatSync(binPath);
  const out = Buffer.from(fs.readFileSync(binPath));
  const reverted = [];
  for (const sub of subs) {
    const orig = Buffer.from(sub.orig, 'hex');
    const patched = Buffer.from(sub.patched, 'hex');
    const nOrig = countAll(out, orig);
    const nPatch = countAll(out, patched);
    if (nPatch === 1 && nOrig === 0) {
      orig.copy(out, out.indexOf(patched));
      reverted.push(sub.id);
    } else if (!(nOrig === 1 && nPatch === 0)) {
      throw new BackendError(
        'INCOMPATIBLE',
        `не удалось откатить сигнатуру "${sub.id}" (nOrig=${nOrig}, nPatch=${nPatch})`,
      );
    }
  }
  if (reverted.length > 0) {
    writeFileAtomic(binPath, out, st.mode & 0o777);
  }

  // Windows: вернуть ярлыкам исходные TargetPath/Arguments/WorkingDirectory/
  // IconLocation из JSON-состояния и удалить состояние.
  let winShortcutsRestored = null;
  if (platform === 'windows') {
    winShortcutsRestored = restoreWinShortcuts({
      binPath,
      runner: opts.runner,
      statePath: opts.shortcutStatePath,
    });
  }

  const removedHooks = removeHooks(systemRoot);
  let libRemoved = false;
  try {
    fs.rmSync(libDir(systemRoot), { recursive: true, force: true });
    libRemoved = true;
  } catch {
    // lib dir отсутствует — ок
  }

  return {
    ok: true,
    cmd: 'uninstall',
    binPath,
    platform,
    reverted,
    winShortcutsRestored,
    removedHooks,
    libRemoved,
    state: 'clean',
  };
}

function doRestore(installDir, patchesPath, systemRoot, opts = {}) {
  const det = detectClient(installDir, patchesPath);
  if (!det.found) throw new BackendError('NOT_FOUND', `клиент не найден в ${installDir}`);
  if (det.running) {
    throw new BackendError('CLIENT_RUNNING', `клиент запущен (${det.binPath}) — закройте его и повторите`);
  }
  assertSafeTarget(det.binPath, systemRoot);

  const binPath = det.binPath;
  const platform = platformOfBin(binPath);
  const bakPath = backupPathFor(binPath);
  const shaPath = backupShaPathFor(binPath);
  if (!fs.existsSync(bakPath) || !fs.existsSync(shaPath)) {
    throw new BackendError(
      'NO_BACKUP',
      'резервная копия оригинального бинарника не найдена — переустановите Lolka X штатно (пакетным менеджером) и повторите restore',
      EXIT_NO_BACKUP,
    );
  }

  const expected = fs.readFileSync(shaPath, 'utf8').trim().split('\n')[0];
  const backupBuf = fs.readFileSync(bakPath);
  const actual = sha256Buf(backupBuf);
  if (actual !== expected) {
    throw new BackendError(
      'BACKUP_CORRUPT',
      `SHA-256 бэкапа не совпадает: ожидалось ${expected}, получено ${actual} (${bakPath})`,
    );
  }

  const st = fs.lstatSync(binPath);
  writeFileAtomic(binPath, backupBuf, st.mode & 0o777);
  // Windows: вернуть ярлыкам исходные свойства и удалить JSON-состояние.
  let winShortcutsRestored = null;
  if (platform === 'windows') {
    winShortcutsRestored = restoreWinShortcuts({
      binPath,
      runner: opts.runner,
      statePath: opts.shortcutStatePath,
    });
  }
  const removedHooks = removeHooks(systemRoot);
  // Ревью B2 #5: как в doUninstall — также удаляем lib dir (apply.py + patches.json).
  let libRemoved = false;
  try {
    fs.rmSync(libDir(systemRoot), { recursive: true, force: true });
    libRemoved = true;
  } catch {
    // lib dir отсутствует — ок
  }

  return {
    ok: true,
    cmd: 'restore',
    binPath,
    platform,
    sha256: actual,
    winShortcutsRestored,
    removedHooks,
    libRemoved,
  };
}

/**
 * Запуск Lolka X через обёртку установщика (C2b). Вызывается GUI-процессом
 * с аргументом --launch <dir> (main.mjs) до создания BrowserWindow.
 *
 * Сценарии (клиент никогда не ломается):
 *  - state 'patched'            — сразу запускаем LolkaX.exe;
 *  - state 'clean'/'partial'    — клиент обновился: тихо перепатчим (install
 *                                 без авто-перенаката хуков) и запускаем;
 *  - state 'incompatible'       — пишем понятное сообщение и запускаем
 *                                 обычный LolkaX.exe;
 *  - not_found / ошибка детекта — сообщение; если бинарник всё же найден —
 *                                 запускаем его, иначе ok:false.
 *
 * spawnFn инжектируется для юнит-тестов: (binPath, args, opts) => child.
 */
export function runLaunch(targetDir, opts = {}) {
  const {
    patchesPath = resolvePatchesPath(),
    spawnFn = defaultSpawnFn,
    log = (msg) => process.stderr.write(`lolkaxmod launch: ${msg}\n`),
    systemRoot = '/',
  } = opts;
  const dir = path.resolve(targetDir || defaultBinPath() || process.cwd());
  let det;
  try {
    det = detectClient(dir, patchesPath);
  } catch (err) {
    det = { found: false, state: 'not_found', binPath: null };
    log(`ошибка детекта: ${err.message}`);
  }

  let binPath = det.binPath ?? null;
  if (!binPath) {
    // detect.mjs мог не найти бинарник по своему имени — пробруем findBinPath.
    try {
      binPath = findBinPath(dir) ?? null;
    } catch {
      binPath = null;
    }
  }
  if (!binPath || !fs.existsSync(binPath)) {
    return {
      ok: false,
      cmd: 'launch',
      code: 'NOT_FOUND',
      dir,
      message: `Lolka X не найден в ${dir} — установите клиент и повторите`,
      spawned: false,
    };
  }

  let repatched = false;
  let repatchInfo = null;
  if (det.state === 'clean' || det.state === 'partial') {
    // Клиент обновился и потерял патчи — тихо перепатчим перед запуском.
    try {
      repatchInfo = doInstall(dir, patchesPath, systemRoot, false, opts);
      repatched = repatchInfo.applied.length > 0;
      log(`клиент ${det.state} — применено подписей: ${repatchInfo.applied.length}`);
    } catch (err) {
      // Не перепатчили — но клиент всё равно запускается обычным образом.
      log(`не удалось перепатчить (${err.code ?? 'ERROR'}: ${err.message}) — запускаю обычный LolkaX.exe`);
    }
  } else if (det.state === 'incompatible') {
    log(
      `сборка несовместима с patches.json (version=${det.version ?? 'неизвестна'}) — ` +
        'запускаю обычный LolkaX.exe без патчей',
    );
  }

  spawnFn(binPath, [], { cwd: path.dirname(binPath), detached: true });
  return {
    ok: true,
    cmd: 'launch',
    dir,
    binPath,
    state: det.state,
    repatched,
    repatchInfo,
    spawned: true,
  };
}

/** Запуск процесса по умолчанию (detached, без ожидания). */
function defaultSpawnFn(binPath, args, spawnOpts = {}) {
  if (process.env.LOLKAX_LAUNCH_DRY_RUN === '1') return null;
  let child;
  try {
    child = spawn(binPath, args, { detached: true, stdio: 'ignore', windowsHide: true, ...spawnOpts });
  } catch (err) {
    // ENOEXEC/EACCES/ENOENT прилетают синхронно от uv_spawn (напр. PE на Linux).
    process.stderr.write(`lolkaxmod launch: не удалось запустить ${binPath}: ${err.message}\n`);
    return null;
  }
  child.on('error', (err) => {
    process.stderr.write(`lolkaxmod launch: ошибка запуска ${binPath}: ${err.message}\n`);
  });
  child.unref();
  return child;
}

const HANDLERS = {
  status: doStatus,
  install: doInstall,
  uninstall: doUninstall,
  restore: doRestore,
  launch: (dir, patchesPath, systemRoot, autoRepatch, opts) => runLaunch(dir, { patchesPath, systemRoot, ...opts }),
};

function parseArgs(argv) {
  const args = { cmd: null, dir: null, systemRoot: '/', autoRepatch: true };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--system-root') args.systemRoot = argv[++i];
    else if (a === '--auto-repatch') args.autoRepatch = true;
    else if (a === '--no-auto-repatch') args.autoRepatch = false;
    else rest.push(a);
  }
  [args.cmd, args.dir] = rest;
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!Object.hasOwn(HANDLERS, args.cmd ?? '') || !args.dir) {
    process.stderr.write(
      'usage: backend.mjs <status|install|uninstall|restore|launch> <dir> [--system-root <root>] [--auto-repatch|--no-auto-repatch]\n',
    );
    process.exit(1);
  }
  const patchesPath = resolvePatchesPath();
  const systemRoot = path.resolve(args.systemRoot);
  const installDir = path.resolve(args.dir);
  try {
    const result = HANDLERS[args.cmd](installDir, patchesPath, systemRoot, args.autoRepatch);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    const code = err instanceof BackendError ? err.code : 'ERROR';
    process.stdout.write(`${JSON.stringify({ ok: false, cmd: args.cmd, code, message: err.message })}\n`);
    process.stderr.write(`lolkaxmod ${args.cmd}: ${code}: ${err.message}\n`);
    process.exit(err.exitCode ?? 1);
  }
}

const normPath = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const isMain = Boolean(process.argv[1]) && normPath(process.argv[1]) === normPath(fileURLToPath(import.meta.url));
if (isMain) main();