#!/usr/bin/env python3
"""LolkaXMod — ЕДИНЫЙ патч «premium-flags»: разлочить всё из точки установки
premium-флагов. Один патч вместо костылей под каждую функцию.

Сигнатуры подстановок лежат в `patches.json` рядом со скриптом — единый
источник для этого CLI и будущего Node.js Installer (платформа `linux`).

В конструкторе ElectronSourcePicker (C2) проставляются два premium-флага,
которые читают ВСЕ гейты пикера:

  * 0x1d3 = AuthStore::permissions() & 1       -> футер / upsell-блок
  * 0x1d4 = ModalDataMap::value(0x1b4) > 0     -> лестница качеств, 60 fps,
                                                  90 fps, кодеки

Обе записи форсируются в 1 («притвориться премиумом» в ОДНОЙ точке):

  1) and $0x1,%al      -> mov $0x1,%al             (2401 -> b001)
  2) setg 0x1d4(%rbx)  -> movb $0x1,0x1d4(%rbx)    (0f9f83d4010000
                                                      -> c683d401000001)

Разблокируется разом: все 5 разрешений (480p…4K), 60 fps И 90 fps (90 fps
появляется лишь при разрешении ≠ 4K и гейтится ТЕМ ЖЕ флагом 0x1d4), все
кодеки, премиум-футер. Записей в 0x1d3/0x1d4 в бинарнике больше нет — форс
не затирается позже.

Меню ДЕЙСТВУЮЩЕГО эфира (in-stream) берёт premium из ДРУГОГО источника
(Session::self()->0x8c), а не из picker-флагов 0x1d3/0x1d4 — поэтому замки
в нём отдельные. Три сабпатча это чинят:
  * 60fps locked -> 0  (xor %ecx,%ecx + nops)
  * 90fps locked -> 0  (mov $0x0,%bpl вместо xor $0x1,%bpl)
  * streamResolutionOptions: test %esi,%esi; je +0x100 -> 6×nop
    (in-stream замок разрешения качества: без перехода в ветку «заблокировано»
    список качеств остаётся полностью доступен)
Они безвредны; для автоматического перенаката после обновлений Lolka X
используется `LolkaXMod Installer` (хуки `pacman`/`apt`).

Поиск — по уникальным байтовым контекстам: не зависят от nm/мейнгла и от
сдвига адресов при обновлении пакета. Перед записью сверяется ожидаемое
состояние байтов (scan-страховка). Идемпотентен.

Использование:
  sudo python3 patch-lolkax.py               # применить (платформа auto)
  sudo python3 patch-lolkax.py --revert      # откатить (вернуть оригинал)
  python3 patch-lolkax.py --check [binpath]  # read-only статус подстановок
  python3 patch-lolkax.py --platform windows lolka-x-win/extracted/LolkaX.exe
Платформа определяется по magic-байтам файла (ELF -> linux, MZ -> windows);
--platform {auto,linux,windows} переопределяет автоопределение.
"""
import json
import sys
from pathlib import Path

DEFAULT_BIN = "/opt/lolka-x/bin/lolka-x"
PATCHES_JSON = Path(__file__).resolve().parent / "patches.json"
PLATFORMS = ("auto", "linux", "windows")


def detect_platform(data: bytes) -> str:
    """Платформа по magic-байтам: ELF -> linux, MZ (PE) -> windows."""
    if data[:4] == b"\x7fELF":
        return "linux"
    if data[:2] == b"MZ":
        return "windows"
    raise SystemExit(
        "ERROR: не удалось определить платформу по magic-байтам "
        "(ожидался ELF \\x7fELF или PE MZ); укажите --platform linux|windows"
    )


def load_patch(platform: str) -> dict:
    """Прочитать сигнатуры из patches.json (рядом со скриптом)."""
    with open(PATCHES_JSON, "rb") as f:
        doc = json.load(f)
    plat = doc["platforms"][platform]
    subs = [
        {
            "id": s["id"],
            "desc": s["desc"],
            "orig": bytes.fromhex(s["orig"]),
            "patched": bytes.fromhex(s["patched"]),
        }
        for s in plat["subs"]
    ]
    if not subs:
        raise SystemExit(
            f"ERROR: в {PATCHES_JSON} нет подстановок для платформы {platform!r}"
        )
    return {"name": plat["name"], "subs": subs}


def apply_sub(data: bytearray, patch: dict, sub: dict, revert: bool):
    """Вернуть 'written' | 'already' | None (ни одного состояния не найдено)."""
    find, repl = (sub["patched"], sub["orig"]) if revert else (sub["orig"], sub["patched"])
    n = data.count(find)
    if n == 0:
        # уже в целевом состоянии?
        return "already" if data.count(repl) else None
    if n > 1:
        raise SystemExit(
            f"ERROR [{patch['name']}]: контекст для {sub['id']} найден {n}× "
            f"(ожидался 1) — бинарник изменился, пересмотреть патч"
        )
    idx = data.find(find)
    data[idx: idx + len(repl)] = repl
    return "written"


def check_sub(data: bytearray, sub: dict) -> tuple[str, int, int]:
    """Read-only статус: ('orig'|'patched'|'ambiguous'|'missing', n_orig, n_patched)."""
    n_orig = data.count(sub["orig"])
    n_patched = data.count(sub["patched"])
    if n_orig == 1 and n_patched == 0:
        return "orig", n_orig, n_patched
    if n_patched == 1 and n_orig == 0:
        return "patched", n_orig, n_patched
    if n_orig or n_patched:
        return "ambiguous", n_orig, n_patched
    return "missing", n_orig, n_patched


def run_check(data: bytearray, patch: dict, binpath: str) -> None:
    ok = 0
    lines = []
    for sub in patch["subs"]:
        state, n_orig, n_pat = check_sub(data, sub)
        if state == "orig":
            ok += 1
            lines.append(f"  {sub['id']}:orig (не пропатчено)")
        elif state == "patched":
            ok += 1
            lines.append(f"  {sub['id']}:пропатчено")
        else:
            lines.append(
                f"  {sub['id']}:ОШИБКА state={state} orig={n_orig} patched={n_pat}"
            )
    print(f"CHECK [{patch['name']}] @ {binpath}:")
    print("\n".join(lines))
    print(f"{'OK' if ok == len(patch['subs']) else 'FAIL'}: {ok}/{len(patch['subs'])}")
    raise SystemExit(0 if ok == len(patch["subs"]) else 1)


def main() -> None:
    args = sys.argv[1:]
    revert = "--revert" in args
    check = "--check" in args
    args = [a for a in args if a not in ("--revert", "--check")]

    platform = "auto"
    if "--platform" in args:
        i = args.index("--platform")
        if i + 1 >= len(args) or args[i + 1].startswith("--"):
            raise SystemExit(f"ERROR: --platform требует значение {PLATFORMS}")
        platform = args[i + 1]
        args = args[:i] + args[i + 2 :]
    if platform not in PLATFORMS:
        raise SystemExit(f"ERROR: --platform должен быть одним из {PLATFORMS}")

    binpath = args[0] if args else DEFAULT_BIN

    with open(binpath, "rb") as f:
        data = bytearray(f.read())

    if platform == "auto":
        platform = detect_platform(bytes(data))
    patch = load_patch(platform)

    if check:
        run_check(data, patch, binpath)
        return

    results = []
    changed = 0
    for sub in patch["subs"]:
        state = apply_sub(data, patch, sub, revert)
        if state is None:
            raise SystemExit(
                f"ERROR [{patch['name']}]: не найдено ни orig-ни patched-состояние для "
                f"{sub['id']} ({sub['desc']}) — функция/кодировка изменились, пересмотреть патч"
            )
        if state == "written":
            changed += 1
            results.append(f"{sub['id']}: ✎")
        else:
            results.append(f"{sub['id']}: уже {'откачено' if revert else 'пропатчено'}")

    if changed == len(patch["subs"]) or (changed and not revert):
        status = "REVERTED" if revert else "PATCHED"
    else:
        status = "OK"
    print(f"{status} [{patch['name']}]: " + " | ".join(results) + f"  @ {binpath}")

    if changed:
        with open(binpath, "wb") as f:
            f.write(data)


if __name__ == "__main__":
    main()