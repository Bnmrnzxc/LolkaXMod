# LolkaXMod

Патч и графический установщик для нативного Qt-клиента **Lolka X**: снимает клиентские ограничения качества и частоты кадров при демонстрации экрана (`480p…4K`, `30 / 60 / 90 fps`) как в окне запуска стрима, так и во время работающего эфира. Профиль, авторизация и права аккаунта не изменяются.

## Поддерживаемые платформы

- **Linux (x86-64):** готово и проверено на Lolka X `2.0.48`, `2.0.65`, `2.0.68`.
- **Windows (x86-64):** в разработке (отдельный этап после Linux).

## Состав репозитория

- `patches.json` — единый файл sigScan-сигнатур (5 независимых подстановок без абсолютных адресов).
- `installer/` — графическое приложение **LolkaXMod Installer** (Electron + чистый Node.js backend, повышение прав на Linux через `pkexec` + `ELECTRON_RUN_AS_NODE=1`, резервная копия оригинала с проверкой SHA-256, авто-перенакат после обновлений).
- `patch-lolkax.py` — лёгкий CLI-скрипт (читает `patches.json`), поддерживает применение, `--check` и `--revert`.
- `.github/workflows/build.yml` — сборка Linux-артефактов (`AppImage` и `DEB` + `.sha256`).

## Установка через LolkaXMod Installer (Linux)

1. Закройте клиент Lolka X.
2. Запустите `LolkaXMod Installer` (`AppImage` или установленный `.deb`).
   - На Arch Linux и других системах без `fuse2` запускайте `AppImage` так:
     ```bash
     APPIMAGE_EXTRACT_AND_RUN=1 ./"LolkaXMod Installer-0.1.0.AppImage"
     ```
3. Нажмите **«Установить / обновить»** и подтвердите запрос прав (`pkexec`).
   - Опция **«Автоматически перенакатывать после обновлений Lolka X»** (включена по умолчанию) ставит штатный хук пакетного менеджера:
     - Arch Linux: `/etc/pacman.d/hooks/lolkaxmod.hook` (срабатывает автоматически при обновлении клиента через встроенный апдейтер `pacman -U` или `pacman`/`yay`);
     - Debian/Ubuntu: `/etc/apt/apt.conf.d/99-lolkaxmod` (`DPkg::Post-Invoke`).
   - Если в новой версии клиента сигнатуры перестанут совпадать, хук не прерывает обновление пакета, ничего не записывает и выводит предупреждение.
4. Для отката используйте **«Удалить мод»** (откат подстановок + удаление хука) или **«Восстановить Lolka X»** (восстановление сохранённого оригинала с проверкой SHA-256).

## Использование CLI (`patch-lolkax.py`)

```bash
python3 patch-lolkax.py --check          # read-only проверка статуса подстановок
sudo python3 patch-lolkax.py             # применить патч к /opt/lolka-x/bin/lolka-x
sudo python3 patch-lolkax.py --revert    # откатить к оригиналу
```

## Разработка и тесты

```bash
cd installer
npm ci

# Базовые тесты (без бинарника клиента, как в CI)
npm test

# Полный прогон с чистой копией бинарника Lolka X
LOLKAX_CLEAN_BIN=/path/to/clean/lolka-x npm test

# Локальная сборка Linux AppImage / DEB
npm run dist:appimage
npm run dist:linux
```
