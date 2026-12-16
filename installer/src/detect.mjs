// detect.mjs — детекция клиента Lolka X. Чистый Node.js (ESM), без Electron.
//
// detectClient(installDir, patchesPath) -> {
//   found, binPath, version, state, matchedCount, totalCount, running
// }
// state: 'clean' | 'patched' | 'partial' | 'incompatible' | 'not_found'
//
// Правила состояния (ревью B1):
// - Для каждого sub из patches.json ровно одно из состояний с count === 1:
//   (nOrig === 1 && nPatched === 0) — clean, или (nPatched === 1 && nOrig === 0) — patched.
// - Любое дублирование (> 1), одновременное присутствие обоих состояний или
//   отсутствие обеих сигнатур -> общий статус 'incompatible'.
// - Пустой/отсутствующий patches.json (subs.length === 0) -> 'incompatible'.
//
// Facts:
// - Путь по умолчанию на Linux: /opt/lolka-x (бинарник /opt/lolka-x/bin/lolka-x).
// - Путь по умолчанию на Windows: %LOCALAPPDATA%\Programs\lolka\LolkaX.exe
//   (фактический каталог из NSIS-установщика LolkaX-*-Setup.exe), плюс
//   автопоиск по типичным каталогам AppData / Program Files и реестру
//   InstallLocation (GUID 4e6d01dc-9649-49c3-9ae2-2be9327ff928).
// - Версия (напр. "2.0.65") хранится внутри бинарника как UTF-16LE-строка и
//   читается прямо из файла — без зависимости от pacman -Q / dpkg.
// - На Windows (PE) версия читается из ресурса версии (VS_FIXEDFILEINFO,
//   сигнатура 0xFEEF04BD в секции .rsrc) — readPeVersion().
// - Платформа для выбора подписей определяется по magic-байтам бинарника
//   (ELF -> linux, MZ -> windows), а не по ОС хоста: ручная папка/файл с
//   LolkaX.exe детектируется на любой ОС.
// - Сигнатуры подстановок берутся из patches.json (schemaVersion=1,
//   platforms.<linux|windows>.subs[].orig/patched — hex-байты).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// Кандидаты расположения бинарника внутри installDir (Linux + Windows).
const BIN_CANDIDATES = ['bin/lolka-x', 'lolka-x', 'LolkaX.exe', 'bin/lolka-x.exe', 'lolka-x.exe'];

/** hex-строка -> Buffer; null если строка невалидна. */
function hexToBuf(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

/** Сколько раз needle встречается в haystack (пересечения учитываются). */
function countOccurrences(haystack, needle) {
  if (!needle || needle.length === 0) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return count;
}

/**
 * Извлекает версию клиента из буфера бинарника.
 * Версия — UTF-16LE-строка вида "X.Y.Z[.W]" (на 2.0.65 — единственное
 * вхождение "2.0.65",offset ~35309712). Машина кода содержит мусорные
 * UTF-16LE-совпадения (напр. "127.0.0.1" встречается чаще), поэтому
 * кандидат выбирается по близости к подстроке "lolka" (версия лежит в
 * строковом блоке рядом с именем клиента), при равенстве дистанции —
 * по частоте. Fallback без "lolka" — самый частый кандидат.
 */
export function extractVersion(buf) {
  const views = buf.length % 2 === 0 ? [buf] : [buf, buf.subarray(1)];
  const candidates = []; // { v, pos }
  const lolkaPositions = [];
  for (const view of views) {
    const text = view.toString('utf16le');
    const vRe = /(?:^|[^\d.])(\d{1,3}\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)(?![\d.])/g;
    let m;
    while ((m = vRe.exec(text)) !== null) {
      candidates.push({ v: m[1], pos: m.index + m[0].length - m[1].length });
    }
    const lRe = /lolka/gi;
    while ((m = lRe.exec(text)) !== null) lolkaPositions.push(m.index);
  }
  if (candidates.length === 0) return null;

  if (lolkaPositions.length === 0) {
    const freq = new Map();
    for (const c of candidates) freq.set(c.v, (freq.get(c.v) || 0) + 1);
    return [...freq.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }

  for (const c of candidates) {
    let dist = Infinity;
    for (const l of lolkaPositions) {
      const d = Math.abs(c.pos - l);
      if (d < dist) dist = d;
    }
    c.dist = dist;
  }
  candidates.sort((a, b) => a.dist - b.dist);
  return candidates[0].v;
}

export const WIN_LOLKA_APP_GUID = '4e6d01dc-9649-49c3-9ae2-2be9327ff928';

export const WIN_UNINSTALL_REG_PATHS = [
  `HKCU:\\Software\\${WIN_LOLKA_APP_GUID}`,
  `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_LOLKA_APP_GUID}`,
  `HKLM:\\Software\\${WIN_LOLKA_APP_GUID}`,
  `HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_LOLKA_APP_GUID}`,
];

/**
 * Кандидаты каталогов установки Lolka X на Windows (в порядке приоритета).
 * Первым идёт фактический дефолт NSIS-установщика (%LOCALAPPDATA%\Programs\lolka),
 * затем остальные варианты в Local/Roaming AppData и Program Files.
 */
export function winCandidateDirs(env = process.env, homedir = os.homedir(), pathMod = path) {
  const local = env.LOCALAPPDATA || pathMod.join(homedir, 'AppData', 'Local');
  const roaming = env.APPDATA || pathMod.join(homedir, 'AppData', 'Roaming');
  const pf = env.ProgramFiles || env.PROGRAMFILES || '';
  const pf86 = env['ProgramFiles(x86)'] || '';
  const raw = [
    pathMod.join(local, 'Programs', 'lolka'),
    pathMod.join(local, 'Programs', 'Lolka X'),
    pathMod.join(local, 'Programs', 'LolkaX'),
    pathMod.join(local, 'lolka'),
    pathMod.join(local, 'Lolka X'),
    pathMod.join(local, 'LolkaX'),
    pathMod.join(roaming, 'lolka'),
    pathMod.join(roaming, 'Lolka X'),
    pathMod.join(roaming, 'LolkaX'),
    ...(pf ? [pathMod.join(pf, 'lolka'), pathMod.join(pf, 'Lolka X'), pathMod.join(pf, 'LolkaX')] : []),
    ...(pf86 ? [pathMod.join(pf86, 'lolka'), pathMod.join(pf86, 'Lolka X')] : []),
  ];
  const seen = new Set();
  const out = [];
  for (const d of raw) {
    const key = d.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(d);
    }
  }
  return out;
}

/**
 * Читает InstallLocation Lolka X из реестра Windows (HKCU/HKLM, UTF-8).
 * Вызывается только если стандартные каталоги winCandidateDirs() пусты.
 */
export function readWinRegInstallLocation() {
  if (process.platform !== 'win32') return null;
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$paths = @(${WIN_UNINSTALL_REG_PATHS.map((p) => `'${p}'`).join(',')})`,
    'foreach ($p in $paths) {',
    '  try {',
    '    $v = (Get-ItemProperty -Path $p -Name InstallLocation -ErrorAction Stop).InstallLocation',
    '    if ($v) { Write-Output $v; break }',
    '  } catch {}',
    '}',
  ].join('\n');
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return out ? out.split(/\r?\n/)[0].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Автопоиск LolkaX.exe на Windows:
 * 1) стандартные каталоги AppData / Program Files (мгновенно, без подпроцессов);
 * 2) InstallLocation из реестра Windows (для нестандартных путей установки);
 * 3) fallback %LOCALAPPDATA%\Programs\lolka\LolkaX.exe.
 */
export function findDefaultWinBinPath({ env = process.env, homedir = os.homedir(), readRegistry = readWinRegInstallLocation } = {}) {
  const dirs = winCandidateDirs(env, homedir);
  for (const dir of dirs) {
    const found = findBinPath(dir);
    if (found) return found;
  }
  const regDir = readRegistry?.();
  if (regDir) {
    const found = findBinPath(regDir);
    if (found) return found;
  }
  return path.join(dirs[0], 'LolkaX.exe');
}

/** Путь к бинарнику по умолчанию: linux /opt/lolka-x/bin/lolka-x, win автопоиск AppData/реестр. */
export function defaultBinPath() {
  if (process.platform === 'win32') {
    return findDefaultWinBinPath();
  }
  return '/opt/lolka-x/bin/lolka-x';
}

/** Платформа бинарника по magic-байтам: 'linux' (ELF), 'windows' (PE/MZ) или null. */
export function detectPlatformBuf(buf) {
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'linux';
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return 'windows';
  return null;
}

/**
 * Версия клиента из PE-ресурса версии (VS_FIXEDFILEINFO).
 * DOS header (e_lfanew @ 0x3C) -> PE header -> секция .rsrc ->
 * сигнатура 0xFEEF04BD -> dwFileVersionMS/LS. Возвращает "major.minor.patch"
 * (или "major.minor.patch.build", если build !== 0); null если не PE/нет ресурса.
 */
export function readPeVersion(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(0x200);
    const nHead = fs.readSync(fd, head, 0, head.length, 0);
    if (nHead < 0x40 || head.toString('latin1', 0, 2) !== 'MZ') return null;
    const peOff = head.readUInt32LE(0x3c);
    const pe = Buffer.alloc(24 + 240 + 40 * 16);
    const nPe = fs.readSync(fd, pe, 0, pe.length, peOff);
    if (nPe < 24 || pe.toString('latin1', 0, 4) !== 'PE\0\0') return null;
    const nSections = pe.readUInt16LE(6);
    const sizeOpt = pe.readUInt16LE(20);
    const secOff = 24 + sizeOpt;
    let rsrc = null;
    for (let i = 0; i < nSections; i++) {
      const s = secOff + i * 40;
      if (pe.toString('latin1', s, s + 8).replace(/\0+$/, '') !== '.rsrc') continue;
      rsrc = { size: pe.readUInt32LE(s + 16), ptr: pe.readUInt32LE(s + 20) };
      break;
    }
    if (!rsrc || rsrc.size === 0) return null;
    const sec = Buffer.alloc(Math.min(rsrc.size, 64 * 1024));
    const nSec = fs.readSync(fd, sec, 0, sec.length, rsrc.ptr);
    const sig = Buffer.from([0xbd, 0x04, 0xef, 0xfe]); // VS_FIXEDFILEINFO
    const idx = sec.indexOf(sig);
    if (idx === -1 || idx + 16 > nSec) return null;
    const ms = sec.readUInt32LE(idx + 8);
    const ls = sec.readUInt32LE(idx + 12);
    const major = ms >>> 16;
    const minor = ms & 0xffff;
    const patch = ls >>> 16;
    const build = ls & 0xffff;
    return build !== 0 ? `${major}.${minor}.${patch}.${build}` : `${major}.${minor}.${patch}`;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Бинарник клиента по пути installDir: либо файл (проверяется magic-байтом
 * ELF/MZ — ручная выборка LolkaX.exe/lolka-x на любой ОС), либо каталог
 * с кандидатами BIN_CANDIDATES. null если не найдено.
 */
export function findBinPath(installDir) {
  let st;
  try {
    st = fs.statSync(installDir);
  } catch {
    return null;
  }
  if (st.isFile()) {
    const fd = fs.openSync(installDir, 'r');
    let head;
    try {
      head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
    } finally {
      fs.closeSync(fd);
    }
    return detectPlatformBuf(head) ? installDir : null;
  }
  for (const cand of BIN_CANDIDATES) {
    const p = path.join(installDir, cand);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Запущен ли процесс с данным бинарником.
 * Linux (ревью B2 #4): точное сравнение путей —
 * /proc/<pid>/exe === binReal либо полный argv[0] === binPath / binReal
 * (в т.ч. resolved argv[0]); basename используется только если путь
 * процесса не удалось зарезолвить (нет /proc/<pid>/exe). Собственный
 * process.pid пропускается.
 * win32: tasklist по имени образа.
 */
export function isRunning(binPath) {
  const base = path.basename(binPath).toLowerCase();
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true });
      return out.toLowerCase().includes(base);
    } catch {
      return false;
    }
  }
  const selfPid = process.pid;
  let binReal = null;
  try {
    binReal = fs.realpathSync(binPath);
  } catch {
    // бинарник недоступен — остаётся только точное сравнение с argv[0]
  }
  const binAbs = path.resolve(binPath);
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === selfPid) continue;
      let argv0 = null;
      try {
        // Только argv[0], а не все аргументы cmdline.
        argv0 = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0')[0];
      } catch {
        // нет доступа к cmdline процесса — пропускаем
      }
      let exe = null;
      try {
        // /proc/<pid>/exe — реальный путь к исполняемому файлу.
        exe = fs.readlinkSync(`/proc/${entry}/exe`);
      } catch {
        // процесс уже завершился / нет доступа
      }

      // Точное сравнение: exe процесса === binReal.
      if (exe && binReal && exe === binReal) return true;
      if (!argv0) continue;
      // Полный argv[0] === binPath / binReal.
      if (argv0 === binAbs || argv0 === binPath || (binReal && argv0 === binReal)) return true;
      let argv0Real = null;
      try {
        argv0Real = fs.realpathSync(argv0);
      } catch {
        // argv[0] не резолвится (процесс с перезаписанным argv)
      }
      if (argv0Real && binReal && argv0Real === binReal) return true;
      // Basename — только если путь процесса не удалось зарезолвить.
      if (!exe && path.basename(argv0).toLowerCase() === base) return true;
    }
  } catch {
    // /proc недоступен (не Linux) — считаем, что не запущен
  }
  return false;
}

/**
 * Детекция состояния клиента Lolka X в installDir по подписям patchesPath.
 * Только чтение: бинарник и patches.json не изменяются.
 *
 * @param {string} [installDir] каталог установки (linux: /opt/lolka-x; windows:
 *   %LOCALAPPDATA%\Programs\Lolka X) или путь к бинарнику; по умолчанию defaultBinPath()
 * @param {string} patchesPath путь к patches.json (schemaVersion=1)
 */
export function detectClient(installDir, patchesPath) {
  const result = {
    found: false,
    binPath: null,
    version: null,
    state: 'not_found',
    matchedCount: 0,
    totalCount: 0,
    running: false,
  };

  // 1) Ищем бинарник.
  const binPath = findBinPath(installDir ?? defaultBinPath());
  if (!binPath) return result;
  result.found = true;
  result.binPath = binPath;

  // 2) Читаем бинарник один раз.
  const buf = fs.readFileSync(binPath);
  result.running = isRunning(binPath);

  // Платформа — по magic-байтам бинарника (ручная выборка LolkaX.exe
  // на любой ОС), fallback — платформа хоста.
  const platform = detectPlatformBuf(buf) ?? (process.platform === 'win32' ? 'windows' : 'linux');

  // 3) Версия: PE -> ресурс версии, ELF -> UTF-16LE-строка в бинарнике.
  result.version = platform === 'windows' ? readPeVersion(binPath) ?? extractVersion(buf) : extractVersion(buf);

  // 4) Подписи для определённой платформы.
  let subs = [];
  try {
    const doc = JSON.parse(fs.readFileSync(patchesPath, 'utf8'));
    subs = doc?.platforms?.[platform]?.subs ?? [];
  } catch {
    subs = []; // нет patches.json — считаем, что подписей нет
  }
  result.totalCount = subs.length;

  // Пустой или отсутствующий patches.json: подписей нет — состояние не заявляем.
  if (subs.length === 0) {
    result.state = 'incompatible';
    return result;
  }

  // 4) Сопоставляем подписи со строгой уникальностью на каждый sub:
  // ровно (nOrig === 1 && nPatched === 0) — clean, либо (nPatched === 1 && nOrig === 0) — patched.
  // Дублирование (> 1), оба состояния одновременно или отсутствие обеих сигнатур
  // переводят общий статус в 'incompatible'.
  let patchedCount = 0;
  let cleanCount = 0;
  let ambiguous = false;
  for (const sub of subs) {
    const orig = hexToBuf(sub.orig);
    const patched = hexToBuf(sub.patched);
    if (!orig || !patched) {
      ambiguous = true;
      continue;
    }
    const nOrig = countOccurrences(buf, orig);
    const nPatch = countOccurrences(buf, patched);
    if (nOrig === 1 && nPatch === 0) cleanCount++;
    else if (nPatch === 1 && nOrig === 0) patchedCount++;
    else ambiguous = true;
  }
  result.matchedCount = patchedCount;

  if (ambiguous) {
    result.state = 'incompatible';
  } else if (patchedCount === subs.length) {
    result.state = 'patched';
  } else if (cleanCount === subs.length) {
    result.state = 'clean';
  } else {
    result.state = 'partial';
  }
  return result;
}
