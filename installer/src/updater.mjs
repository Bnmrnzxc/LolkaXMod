// updater.mjs — чистый контроллер самообновления LolkaXMod Installer (C4)
// поверх electron-updater и GitHub Releases (Bnmrnzxc/LolkaXMod).
//
// Без токенов и секретов:
// - При старте выполняется тихая фоновая проверка (silent: true).
// - Если репозиторий временно закрыт (Private -> 404/403) или нет сети —
//   состояние тихо возвращается в 'idle' без ошибок в интерфейсе.
// - Если найдена версия новее текущей:
//     * Windows NSIS и Linux AppImage (process.env.APPIMAGE) -> кнопка
//       «Обновить» (скачивание с прогрессом + проверка SHA-512) -> «Перезапустить»;
//     * Linux вне AppImage (.deb / linux-unpacked) -> кнопка «Открыть релиз»
//       в браузере без попытки перезаписать системный пакет.

export const RELEASES_URL = 'https://github.com/Bnmrnzxc/LolkaXMod/releases/latest';

const SILENT_ERROR_PATTERNS = [
  /\b404\b/i,
  /\b403\b/i,
  /http\s*error\s*40[34]/i,
  /not\s*found/i,
  /no published versions/i,
  /cannot find latest/i,
  /err_internet_disconnected/i,
  /err_name_not_resolved/i,
  /err_connection/i,
  /err_network/i,
  /enotfound/i,
  /econnrefused/i,
  /econnreset/i,
  /etimedout/i,
  /eai_again/i,
  /socket hang up/i,
];

/** Возвращает true для сетевых ошибок и 404/403 (приватный репозиторий / offline). */
export function isSilentUpdateError(err) {
  const msg = String(err?.message ?? err ?? '');
  return SILENT_ERROR_PATTERNS.some((re) => re.test(msg));
}

/**
 * Может ли electron-updater сам скачать и перезапустить приложение
 * в текущем окружении (Windows NSIS или Linux AppImage).
 */
export function canAutoInstallUpdate({
  platform = process.platform,
  isPackaged = false,
  env = process.env,
} = {}) {
  if (!isPackaged) return false;
  if (platform === 'win32') return true;
  if (platform === 'linux') return Boolean(env?.APPIMAGE);
  return false;
}

/**
 * Создаёт контроллер обновлений с инжекцией autoUpdater для юнит-тестов.
 *
 * Состояния:
 *   idle | checking | up-to-date | available | downloading | downloaded | unavailable | error
 */
export function createUpdaterController({
  autoUpdater = null,
  currentVersion = '0.0.0',
  isPackaged = false,
  platform = process.platform,
  env = process.env,
  openExternal = async () => {},
  onStateChange = () => {},
} = {}) {
  const autoInstallCapable = canAutoInstallUpdate({ platform, isPackaged, env });

  let state = {
    status: 'idle',
    currentVersion,
    availableVersion: null,
    percent: 0,
    canAutoInstall: autoInstallCapable,
    releaseUrl: RELEASES_URL,
    message: '',
  };

  let lastCheckSilent = true;
  let activeDownload = false;
  let checkInFlight = false;

  function emit(patch) {
    state = { ...state, ...patch };
    onStateChange({ ...state });
    return { ...state };
  }

  function getState() {
    return { ...state };
  }

  if (autoUpdater) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    if ('allowPrerelease' in autoUpdater) autoUpdater.allowPrerelease = false;

    autoUpdater.on('checking-for-update', () => {
      if (!lastCheckSilent) {
        emit({ status: 'checking', message: 'Проверка обновлений…' });
      }
    });

    autoUpdater.on('update-available', (info) => {
      checkInFlight = false;
      const version = info?.version ?? null;
      emit({
        status: 'available',
        availableVersion: version,
        percent: 0,
        canAutoInstall: autoInstallCapable,
        message: version ? `Доступно обновление v${version}` : 'Доступно обновление',
      });
    });

    autoUpdater.on('update-not-available', () => {
      checkInFlight = false;
      if (lastCheckSilent) {
        emit({ status: 'idle', availableVersion: null, percent: 0, message: '' });
      } else {
        emit({ status: 'up-to-date', availableVersion: null, percent: 0, message: 'Установлена актуальная версия' });
      }
    });

    autoUpdater.on('download-progress', (progress) => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(progress?.percent) || 0)));
      emit({
        status: 'downloading',
        percent: pct,
        message: `Скачивание обновления: ${pct}%`,
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      activeDownload = false;
      const version = info?.version ?? state.availableVersion;
      emit({
        status: 'downloaded',
        availableVersion: version,
        percent: 100,
        message: version ? `Обновление v${version} готово к установке` : 'Обновление готово к установке',
      });
    });

    autoUpdater.on('error', (err) => {
      const wasDownloading = activeDownload;
      activeDownload = false;
      checkInFlight = false;
      if (!wasDownloading && isSilentUpdateError(err)) {
        if (lastCheckSilent) {
          emit({ status: 'idle', message: '' });
        } else {
          emit({
            status: 'unavailable',
            message: 'Обновления сейчас недоступны (нет сети или репозиторий закрыт)',
          });
        }
        return;
      }
      if (!wasDownloading && lastCheckSilent) {
        // Фоновая проверка при старте никогда не шумит ошибками в UI.
        emit({ status: 'idle', message: '' });
        return;
      }
      emit({
        status: 'error',
        message: `Не удалось обновить: ${err?.message ?? err}`,
      });
    });
  }

  async function check({ silent = false } = {}) {
    if (!isPackaged || !autoUpdater) {
      if (silent) return emit({ status: 'idle', message: '' });
      return emit({
        status: 'unavailable',
        message: 'Проверка обновлений работает только в собранном приложении',
      });
    }
    if (checkInFlight || activeDownload) return getState();
    lastCheckSilent = Boolean(silent);
    checkInFlight = true;
    if (!silent) {
      emit({ status: 'checking', message: 'Проверка обновлений…' });
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      // Некоторые версии electron-updater и кидают исключение, и шлют событие 'error'.
      if (checkInFlight) {
        checkInFlight = false;
        if (silent) {
          emit({ status: 'idle', message: '' });
        } else if (isSilentUpdateError(err)) {
          emit({
            status: 'unavailable',
            message: 'Обновления сейчас недоступны (нет сети или репозиторий закрыт)',
          });
        } else {
          emit({ status: 'error', message: `Ошибка проверки обновлений: ${err?.message ?? err}` });
        }
      }
    }
    return getState();
  }

  async function download() {
    if (state.status !== 'available') return getState();
    if (!autoInstallCapable || !autoUpdater) {
      await openExternal(state.releaseUrl);
      return getState();
    }
    activeDownload = true;
    emit({ status: 'downloading', percent: 0, message: 'Скачивание обновления: 0%' });
    try {
      await autoUpdater.downloadUpdate();
    } catch (err) {
      if (activeDownload) {
        activeDownload = false;
        emit({ status: 'error', message: `Ошибка скачивания: ${err?.message ?? err}` });
      }
    }
    return getState();
  }

  function install() {
    if (state.status !== 'downloaded' || !autoUpdater) return false;
    autoUpdater.quitAndInstall(false, true);
    return true;
  }

  async function openRelease() {
    await openExternal(state.releaseUrl);
    return getState();
  }

  return {
    getState,
    check,
    download,
    install,
    openRelease,
  };
}
