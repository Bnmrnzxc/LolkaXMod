// pkexec.mjs — повышение прав для операций backend на Linux.
//
// GUI работает без root (cross-platform-0.6.0.md §3): системный клиент
// патчится через штатный pkexec, backend запускается от root так:
//
//   pkexec env ELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ASAR=1 \
//     <execPath Electron> <backend.mjs> <cmd> <targetDir> [опции]
//
// ELECTRON_RUN_AS_NODE=1 заставляет бинарник Electron работать как чистый
// Node.js — backend.mjs не тянет GUI-стек.

import { spawn } from 'node:child_process';

/** Аргументы backend.mjs для команды (общие для прямого запуска и pkexec). */
export function backendArgs({ backendPath, cmd, targetDir, systemRoot, autoRepatch }) {
  const args = [backendPath, cmd, targetDir];
  if (cmd === 'install') args.push(autoRepatch === false ? '--no-auto-repatch' : '--auto-repatch');
  if (systemRoot && systemRoot !== '/') args.push('--system-root', systemRoot);
  return args;
}

/** Собирает полный argv для pkexec (без запуска). */
export function buildPkexecArgv({ execPath, backendPath, cmd, targetDir, systemRoot, autoRepatch = true }) {
  return [
    'pkexec',
    'env',
    'ELECTRON_RUN_AS_NODE=1',
    'ELECTRON_NO_ASAR=1',
    execPath,
    ...backendArgs({ backendPath, cmd, targetDir, systemRoot, autoRepatch }),
  ];
}

/**
 * Запускает backend.mjs: через pkexec от root (needRoot=true, по умолчанию
 * на Linux) либо напрямую текущим интерпретатором.
 * Возвращает Promise<{ code, stdout, stderr }>.
 */
export function runBackend({
  execPath,
  backendPath,
  cmd,
  targetDir,
  systemRoot,
  autoRepatch = true,
  needRoot = true,
  env = {},
}) {
  const args = backendArgs({ backendPath, cmd, targetDir, systemRoot, autoRepatch });
  const usePkexec = needRoot && process.platform === 'linux';
  const argv = usePkexec
    ? buildPkexecArgv({ execPath, backendPath, cmd, targetDir, systemRoot, autoRepatch })
    : [execPath, ...args];

  return new Promise((resolve, reject) => {
    // Ревью B2 #2: без pkexec execPath может быть бинарником Electron —
    // без ELECTRON_RUN_AS_NODE=1 он поднимет GUI вместо Node.js.
    // Переменные ставятся дефолтами, чтобы явный env вызывающего мог переопределить.
    const childEnv = usePkexec
      ? { ...process.env, ...env }
      : { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1', ...env };
    const child = spawn(argv[0], argv.slice(1), { env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}