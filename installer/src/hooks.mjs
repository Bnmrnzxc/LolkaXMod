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