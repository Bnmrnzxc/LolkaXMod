// ui-state.mjs — чистый ES-модуль состояний UI LolkaXMod Installer (B3).
// Без Electron/DOM: форматирование карточек, короткого статуса и 5 сценариев
// ошибок. Покрывается tests/ui.test.mjs через node --test.
//
// Сценарии ошибок (карточка B3):
//   CLIENT_RUNNING   — клиент запущен;
//   INCOMPATIBLE     — версия несовместима с patches.json;
//   NOT_FOUND        — клиент не найден в выбранной папке;
//   NO_BACKUP        — нет бэкапа при восстановлении;
//   PKEXEC_CANCELLED / PKEXEC_ERROR — отмена или ошибка pkexec.

/** Подписи состояний детекции для карточки «Статус». */
export const STATE_LABELS = {
  not_found: 'клиент не найден',
  clean: 'оригинал',
  patched: 'мод установлен',
  partial: 'мод установлен частично',
  incompatible: 'несовместим',
};

/**
 * 5 сценариев ошибок: «что произошло + что делать дальше».
 * code — код из backend.mjs / классификации main.mjs.
 */
export const ERROR_SCENARIOS = {
  CLIENT_RUNNING: {
    title: 'Клиент запущен',
    what: 'Lolka X сейчас запущен, поэтому бинарник занят и патч не применён.',
    advice: 'Закройте Lolka X и повторите операцию.',
  },
  INCOMPATIBLE: {
    title: 'Версия несовместима',
    what: 'Сборка Lolka X не совпадает с подписями patches.json — ничего не записано.',
    advice:
      'Обновите или переустановите Lolka X до поддерживаемой версии (например, 2.0.65) и повторите установку.',
  },
  NOT_FOUND: {
    title: 'Клиент не найден',
    what: 'В выбранной папке нет бинарника Lolka X.',
    advice:
      'Нажмите «Выбрать папку» и укажите каталог установки Lolka X (по умолчанию /opt/lolka-x), либо установите клиент.',
  },
  NO_BACKUP: {
    title: 'Нет резервной копии',
    what: 'Оригинал бинарника не сохранён: резервная копия не найдена, восстановиться не из чего.',
    advice:
      'Переустановите Lolka X штатно (пакетным менеджером), затем повторите «Восстановить Lolka X» — бэкап будет создан при следующей установке мода.',
  },
  PKEXEC_CANCELLED: {
    title: 'Запрос root отменён',
    what: 'Вы отменили запрос пароля администратора (pkexec), поэтому системные изменения не выполнены.',
    advice: 'Повторите операцию и подтвердите запрос пароля в окне pkexec.',
  },
  PKEXEC_ERROR: {
    title: 'Ошибка повышения прав',
    what: 'Не удалось запустить pkexec для выполнения операции от root.',
    advice:
      'Убедитесь, что PolicyKit (pkexec) установлен и доступен, затем повторите операцию.',
  },
};

/**
 * Форматирует результат backend'а с ok:false в понятное сообщение.
 * @param {{ok?:boolean, code?:string, message?:string, exitCode?:number}} result
 * @returns {{code:string, title:string, what:string, advice:string, details:string}}
 */
export function formatError(result = {}) {
  const scenario = ERROR_SCENARIOS[result.code];
  if (scenario) {
    return {
      code: result.code,
      title: scenario.title,
      what: result.message ? `${scenario.what} (${result.message})` : scenario.what,
      advice: scenario.advice,
      details: result.message ?? '',
    };
  }
  return {
    code: result.code ?? 'ERROR',
    title: 'Ошибка',
    what: result.message ?? 'Неизвестная ошибка backend\'а.',
    advice: 'Подробности — в раскрывающемся блоке «Подробности».',
    details: result.message ?? '',
  };
}

/**
 * Классификация сбоя запуска backend'а (main.mjs):
 * - ошибка spawn (нет pkexec и т.п.) -> PKEXEC_ERROR;
 * - отмена аутентификации pkexec (stderr 'Authentication revoked'/'Cancelled',
 *   код выхода 126) -> PKEXEC_CANCELLED;
 * - иначе пробрасываем код backend'а или BACKEND_ERROR.
 */
export function classifyBackendFailure({ code, exitCode, stderr, error } = {}) {
  if (error) return { code: 'PKEXEC_ERROR', message: String(error.message ?? error) };
  const text = stderr ?? '';
  if (/authentication revoked|cancelled|отмен/i.test(text) || exitCode === 126) {
    return { code: 'PKEXEC_CANCELLED', message: text.trim() || 'pkexec: аутентификация отменена' };
  }
  if (code) return { code, message: text.trim() || undefined };
  return { code: 'BACKEND_ERROR', message: text.trim() || 'backend вернул не-JSON' };
}

/** Индикатор авто-перенаката для карточки «Статус». */
export function autoRepatchIndicator(installed) {
  return installed ? 'Авто-перенакат: включён' : 'Авто-перенакат: выключен';
}

/**
 * Короткая строка статуса (role="status").
 * @param {object} status результат backend:status (поля detect + backupExists/autoRepatchInstalled)
 * @param {{busy?:boolean}} opts
 */
export function shortStatusText(status, { busy = false } = {}) {
  if (busy) return 'Выполняется операция…';
  if (!status) return 'Проверка клиента…';
  if (!status.found) return 'Клиент Lolka X не найден — выберите папку установки или установите клиент.';
  if (status.running) return 'Клиент запущен — закройте Lolka X перед установкой мода.';
  if (status.state === 'incompatible') return 'Сборка несовместима с patches.json — обновите Lolka X.';
  if (status.state === 'partial') return 'Часть подписей уже применена — запустите установку для завершения.';
  return `Подписи: ${status.matchedCount ?? 0}/${status.totalCount ?? 0}${status.backupExists ? ' · бэкап есть' : ''}`;
}

/**
 * Вью-модель окна: карточки, кнопки, опция авто-перенаката.
 * @param {object|null} status результат backend:status (или detect)
 * @param {{autoRepatchEnabled?:boolean, busy?:boolean, installerVersion?:string}} opts
 */
export function buildView(status, { autoRepatchEnabled = true, busy = false, installerVersion = '' } = {}) {
  const found = Boolean(status?.found);
  const stateKey = status?.state ?? 'not_found';
  return {
    installerVersion,
    client: {
      found,
      path: status?.binPath ?? null,
      text: found ? status.binPath : 'не найден — выберите папку',
    },
    version: status?.version ?? '—',
    state: {
      key: stateKey,
      label: STATE_LABELS[stateKey] ?? stateKey,
      autoRepatchInstalled: Boolean(status?.autoRepatchInstalled),
      autoRepatchIndicator: autoRepatchIndicator(Boolean(status?.autoRepatchInstalled)),
    },
    backupExists: Boolean(status?.backupExists),
    shortStatus: shortStatusText(status, { busy }),
    busy,
    buttons: {
      // Основная кнопка активна только когда клиент найден; выбор папки активен всегда.
      install: { disabled: busy || !found },
      uninstall: { disabled: busy || !found },
      restore: { disabled: busy || !found },
      chooseDir: { disabled: busy, highlighted: !found },
    },
    // Опция чекбокса: что передавать в backend:install.
    installOptions: { autoRepatch: autoRepatchEnabled },
  };
}