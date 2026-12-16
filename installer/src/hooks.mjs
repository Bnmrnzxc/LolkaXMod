// hooks.mjs — штатные хуки пакетных менеджеров для авто-перенакатча (B2).
//
// pacman: <systemRoot>/etc/pacman.d/hooks/lolkaxmod.hook
//         Trigger: File Upgrade/Install на opt/lolka-x/bin/lolka-x,
//         When=PostTransaction, Exec=<systemRoot>/usr/local/lib/lolkaxmod/apply.py
// apt:    <systemRoot>/etc/apt/apt.conf.d/99-lolkaxmod
//         DPkg::Post-Invoke запускает тот же apply.py (всегда exit 0).
//
// apply.py (resources/lolkaxmod-hook-apply.py) копируется установщиком в
// <systemRoot>/usr/local/lib/lolkaxmod/ вместе с копией patches.json.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

export const LIB_REL = path.join('usr', 'local', 'lib', 'lolkaxmod');
export const APPLY_PY_NAME = 'apply.py';
export const PATCHES_NAME = 'patches.json';

export function libDir(systemRoot) {
  return path.join(systemRoot, LIB_REL);
}

export function applyPyPath(systemRoot) {
  return path.join(libDir(systemRoot), APPLY_PY_NAME);
}

export function libPatchesPath(systemRoot) {
  return path.join(libDir(systemRoot), PATCHES_NAME);
}

export function pacmanHookPath(systemRoot) {
  return path.join(systemRoot, 'etc', 'pacman.d', 'hooks', 'lolkaxmod.hook');
}

export function aptConfPath(systemRoot) {
  return path.join(systemRoot, 'etc', 'apt', 'apt.conf.d', '99-lolkaxmod');
}

/** Есть ли под systemRoot каталоги хуков pacman / apt. */
export function detectPackageManagers(systemRoot) {
  const pms = [];
  if (fs.existsSync(path.join(systemRoot, 'etc', 'pacman.d'))) pms.push('pacman');
  if (fs.existsSync(path.join(systemRoot, 'etc', 'apt', 'apt.conf.d'))) pms.push('apt');
  return pms;
}

export function renderPacmanHook(systemRoot) {
  return `[Trigger]
Type = File
Operation = Upgrade
Operation = Install
Target = opt/lolka-x/bin/lolka-x

[Action]
Description = LolkaXMod: re-apply premium patches after a Lolka X update
When = PostTransaction
Exec = ${applyPyPath(systemRoot)}
`;
}

export function renderAptConf(systemRoot) {
  const script = applyPyPath(systemRoot);
  return `# LolkaXMod: авто-перенакатч после обновления Lolka X (apt).
# apply.py всегда завершается с кодом 0, обновление пакетов не ломает.
DPkg::Post-Invoke { "${script} >/dev/null 2>&1 || true"; };
`;
}

/**
 * Ставит хук-файлы для доступных пакетных менеджеров под systemRoot.
 * Возвращает список установленных хуков ('pacman' | 'apt').
 */
export function installHooks(systemRoot, { mode = 0o644 } = {}) {
  const installed = [];
  const pms = detectPackageManagers(systemRoot);
  if (pms.includes('pacman')) {
    const p = pacmanHookPath(systemRoot);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
    fs.writeFileSync(p, renderPacmanHook(systemRoot), { mode });
    installed.push('pacman');
  }
  if (pms.includes('apt')) {
    const p = aptConfPath(systemRoot);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
    fs.writeFileSync(p, renderAptConf(systemRoot), { mode });
    installed.push('apt');
  }
  return installed;
}

/** Удаляет хук-файлы. Возвращает список удалённых путей. */
export function removeHooks(systemRoot) {
  const removed = [];
  for (const p of [pacmanHookPath(systemRoot), aptConfPath(systemRoot)]) {
    try {
      fs.unlinkSync(p);
      removed.push(p);
    } catch {
      // хука нет — пропускаем
    }
  }
  return removed;
}

/** Статус установленных хуков. */
export function hookStatus(systemRoot) {
  const pacman = fs.existsSync(pacmanHookPath(systemRoot));
  const apt = fs.existsSync(aptConfPath(systemRoot));
  return { pacman, apt, kind: pacman ? 'pacman' : apt ? 'apt' : null };
}

// --- C2b: Windows-ярлыки (авто-перенакат через обёртку --launch) ---------------
//
// На win32 авто-перенакат — не хук ПМ, а переключение ярлыков «Lolka X»:
// при install ярлык запускает "<installerExe>" --launch "<lolkaDir>", а
// исходные TargetPath/Arguments/WorkingDirectory/IconLocation сохраняются
// в JSON-состояние рядом с бинарником; при uninstall ярлыки возвращаются.
//
// Runner инжектируется (runWinShortcut): в проде — powershell + WScript.Shell,
// в тестах на Linux — мок, поэтому логика полностью проверяема без Windows.

export const WIN_LNK_BASENAME = 'Lolka X.lnk';
export const WIN_SHORTCUTS_SUFFIX = '.lolkaxmod.shortcuts.json';

/** Путь JSON-состояния ярлыков рядом с бинарником. */
export function winShortcutStatePath(binPath) {
  return binPath + WIN_SHORTCUTS_SUFFIX;
}

/**
 * Каталоги поиска ярлыков «Lolka X» по умолчанию: Рабочий стол и папка
 * Programs меню Пуск (user scope). На не-win32 — [].
 */
export function defaultWinShortcutDirs() {
  if (process.platform !== 'win32') return [];
  const home = process.env.USERPROFILE || os.homedir();
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    path.join(home, 'Desktop'),
    path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ];
}

/** Рекурсивный поиск .lnk с именем WIN_LNK_BASENAME (без учёта регистра). */
export function findWinShortcuts(dirs) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // каталога нет — пропускаем
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase() === WIN_LNK_BASENAME.toLowerCase()) found.push(p);
    }
  };
  for (const d of dirs ?? []) walk(d, 0);
  return found;
}

// C2b (ревью #3): скрипт склеивается реальными \n (не literal "`n"), без
// param(...) — все 6 значений передаются через env LOLKAX_SC_*. В ветке write
// $s.Arguments присваивается безусловно: при restore с пустыми аргументами
// старый --launch "..." гарантированно очищается.
export const WIN_PS_SCRIPT = [
  "$ws = New-Object -ComObject WScript.Shell",
  "$s = $ws.CreateShortcut($env:LOLKAX_SC_LNK)",
  "if ($env:LOLKAX_SC_ACTION -eq 'read') {",
  "  [pscustomobject]@{ targetPath=$s.TargetPath; arguments=$s.Arguments; workingDirectory=$s.WorkingDirectory; iconLocation=$s.IconLocation } | ConvertTo-Json -Compress",
  "} else {",
  "  if ($env:LOLKAX_SC_TARGET) { $s.TargetPath = $env:LOLKAX_SC_TARGET }",
  "  $s.Arguments = $env:LOLKAX_SC_ARGS",
  "  $s.WorkingDirectory = $env:LOLKAX_SC_WORKDIR",
  "  $s.IconLocation = $env:LOLKAX_SC_ICON",
  "  $s.Save()",
  "}",
].join('\n');

/**
 * Runner по умолчанию: powershell.exe + WScript.Shell (COM).
 * action 'read' -> { targetPath, arguments, workingDirectory, iconLocation };
 * action 'write' -> записывает свойства и сохраняет ярлык.
 * Параметры — через env (LOLKAX_SC_ACTION/LNK/TARGET/ARGS/WORKDIR/ICON).
 */
export function runWinShortcutPs({ action, lnkPath, targetPath = '', arguments: args = '', workingDirectory = '', iconLocation = '' }) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_PS_SCRIPT],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        LOLKAX_SC_ACTION: action,
        LOLKAX_SC_LNK: lnkPath,
        LOLKAX_SC_TARGET: targetPath,
        LOLKAX_SC_ARGS: args,
        LOLKAX_SC_WORKDIR: workingDirectory,
        LOLKAX_SC_ICON: iconLocation,
      },
    },
  );
  if (r.status !== 0) {
    throw new Error(`powershell (WScript.Shell ${action}) exited ${r.status}: ${(r.stderr || '').trim()}`);
  }
  if (action === 'read') {
    const out = (r.stdout || '').trim();
    if (!out) throw new Error(`powershell read: пустой вывод для ${lnkPath}`);
    return JSON.parse(out);
  }
  return { ok: true };
}

/** Чтение/запись свойств .lnk; runner инжектируется для тестов на Linux. */
export function runWinShortcut(runner, spec) {
  return (runner ?? runWinShortcutPs)(spec);
}

/** Аргументы обёртки: installerExe запускается с --launch "<lolkaDir>". */
export function winLaunchArguments(lolkaDir) {
  return `--launch "${lolkaDir}"`;
}

/**
 * Переключает найденные ярлыки «Lolka X» на обёртку установщика.
 * Исходные свойства каждого ярлыка сохраняются в JSON-состояние
 * (winShortcutStatePath(binPath)). Возвращает { shortcuts, statePath, lnks }.
 *
 * C2b (ревью #4) — идемпотентность: если файл состояния уже существует,
 * ранее записанные оригинальные свойства (по path.toLowerCase()) переиспользуются
 * и НЕ затираются при повторном install. Ярлык, у которого targetPath уже равен
 * installerExe или arguments уже содержит --launch, в оригиналы не сохраняется
 * (он уже переключён на обёртку).
 */
export function repatchWinShortcuts({ binPath, lolkaDir, installerExe, dirs, runner }) {
  const lnks = findWinShortcuts(dirs ?? defaultWinShortcutDirs());
  const statePath = winShortcutStatePath(binPath);

  // Previously saved original properties (idempotent repatch).
  const prevOrigins = new Map();
  try {
    const prev = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    for (const sc of prev.shortcuts ?? []) {
      if (sc?.path) prevOrigins.set(String(sc.path).toLowerCase(), sc);
    }
  } catch {
    // Состояния нет или оно битое — оригиналы пишем свежими.
  }

  const alreadyRepatched = (o) =>
    String(o?.targetPath ?? '').toLowerCase() === String(installerExe).toLowerCase() ||
    String(o?.arguments ?? '').includes('--launch');

  const state = { version: 1, binPath, lolkaDir, installerExe, shortcuts: [] };
  const args = winLaunchArguments(lolkaDir);
  for (const lnk of lnks) {
    const prev = prevOrigins.get(String(lnk).toLowerCase());
    let orig;
    if (prev && !alreadyRepatched(prev)) {
      orig = prev; // уже сохранённый оригинал — не затираем
    } else {
      const fresh = runWinShortcut(runner, { action: 'read', lnkPath: lnk });
      orig = alreadyRepatched(fresh)
        ? { targetPath: '', arguments: '', workingDirectory: '', iconLocation: '' }
        : fresh;
    }
    state.shortcuts.push({
      path: lnk,
      targetPath: orig.targetPath ?? '',
      arguments: orig.arguments ?? '',
      workingDirectory: orig.workingDirectory ?? '',
      iconLocation: orig.iconLocation ?? '',
    });
    runWinShortcut(runner, {
      action: 'write',
      lnkPath: lnk,
      targetPath: installerExe,
      arguments: args,
      workingDirectory: orig.workingDirectory || lolkaDir,
      iconLocation: orig.iconLocation ?? '',
    });
  }
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return { shortcuts: state.shortcuts.length, statePath, lnks };
}

/**
 * Возвращает ярлыкам исходные TargetPath/Arguments/WorkingDirectory/IconLocation
 * из JSON-состояния и удаляет состояние. Возвращает { restored, statePath }.
 */
export function restoreWinShortcuts({ binPath, runner, statePath }) {
  const sp = statePath ?? winShortcutStatePath(binPath);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(sp, 'utf8'));
  } catch {
    return { restored: 0, statePath: sp }; // состояния нет — ярлыки не тронуты
  }
  let restored = 0;
  for (const sc of state.shortcuts ?? []) {
    runWinShortcut(runner, {
      action: 'write',
      lnkPath: sc.path,
      targetPath: sc.targetPath ?? '',
      arguments: sc.arguments ?? '',
      workingDirectory: sc.workingDirectory ?? '',
      iconLocation: sc.iconLocation ?? '',
    });
    restored++;
  }
  try {
    fs.unlinkSync(sp);
  } catch {
    // состояние уже удалено — ок
  }
  return { restored, statePath: sp };
}