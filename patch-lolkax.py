#!/usr/bin/env python3
"""LolkaXMod — ЕДИНЫЙ патч «premium-flags»: разлочить всё из точки установки
premium-флагов. Один патч вместо костылей под каждую функцию.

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
(Session::self()->0x8c), а не из picker-флагов 0x1d3/0x1d4 — поэтому замок
на 60/90 fps в нём отдельный. Два сабпатча это чинят:
  * 60fps locked -> 0  (xor %ecx,%ecx + nops)
  * 90fps locked -> 0  (mov $0x0,%bpl вместо xor $0x1,%bpl)
Они безвредны и слетят при первом же `yay -S` (новый бинарник).

Поиск — по уникальным байтовым контекстам: не зависят от nm/мейнгла и от
сдвига адресов при обновлении пакета. Перед записью сверяется ожидаемое
состояние байтов (сигScan-страховка). Идемпотентен.

Использование:
  sudo python3 patch-lolkax.py            # применить
  sudo python3 patch-lolkax.py --revert   # откатить (вернуть оригинал)
"""
import struct
import sys

DEFAULT_BIN = "/opt/lolka-x/bin/lolka-x"

PATCH = {
    "name": "premium-flags",
    "subs": [
        {
            "desc": "0x1d3 permissions&1 -> 1",
            # and $0x1,%al; mov %al,0x1d3(%rbx)
            "orig": bytes.fromhex("24018883d3010000"),
            "patched": bytes.fromhex("b0018883d3010000"),
        },
        {
            "desc": "0x1d4 tier>0 -> 1",
            # setg 0x1d4(%rbx)  ->  movb $0x1,0x1d4(%rbx)
            "orig": bytes.fromhex("0f9f83d4010000"),
            "patched": bytes.fromhex("c683d401000001"),
        },
        {
            "desc": "60fps locked -> 0 (in-stream menu)",
            # mov %ebp,%ecx; not %cl; and %al,%cl  ->  xor %ecx,%ecx + nops
            "orig": bytes.fromhex("89e9f6d120c1"),
            "patched": bytes.fromhex("31c990909090"),
        },
        {
            "desc": "90fps locked -> 0 (in-stream menu)",
            # xor $0x1,%bpl  ->  mov $0x0,%bpl
            "orig": bytes.fromhex("4080f50140886c2418"),
            "patched": bytes.fromhex("40c6c50040886c2418"),
        },
    ],
}


def load_segments(data: bytes):
    """PT_LOAD-сегменты ELF: (vaddr, file_off, filesz) для отчёта."""
    e_phoff = struct.unpack_from("<Q", data, 0x20)[0]
    e_phentsize = struct.unpack_from("<H", data, 0x36)[0]
    e_phnum = struct.unpack_from("<H", data, 0x38)[0]
    segs = []
    for i in range(e_phnum):
        off = e_phoff + i * e_phentsize
        p_type, _ = struct.unpack_from("<II", data, off)
        p_offset, p_vaddr, _, p_filesz, _ = struct.unpack_from("<QQQQQ", data, off + 8)
        if p_type == 1:
            segs.append((p_vaddr, p_offset, p_filesz))
    return segs


def foff_to_vaddr(segs, foff: int):
    for va, off, sz in segs:
        if off <= foff < off + sz:
            return va + (foff - off)
    return None


def apply_sub(data: bytearray, sub: dict, revert: bool):
    """Вернуть 'written' | 'already' | None (ни одного состояния не найдено)."""
    find, repl = (sub["patched"], sub["orig"]) if revert else (sub["orig"], sub["patched"])
    n = data.count(find)
    if n == 0:
        # уже в целевом состоянии?
        return "already" if data.count(repl) else None
    if n > 1:
        raise SystemExit(
            f"ERROR [{PATCH['name']}]: контекст для {sub['desc']} найден {n}× "
            f"(ожидался 1) — бинарник изменился, пересмотреть патч"
        )
    idx = data.find(find)
    data[idx: idx + len(repl)] = repl
    return "written"


def main() -> None:
    args = sys.argv[1:]
    revert = "--revert" in args
    args = [a for a in args if a != "--revert"]
    binpath = args[0] if args else DEFAULT_BIN

    with open(binpath, "rb") as f:
        data = bytearray(f.read())
    segs = load_segments(bytes(data))

    results = []
    changed = 0
    for sub in PATCH["subs"]:
        state = apply_sub(data, sub, revert)
        if state is None:
            raise SystemExit(
                f"ERROR [{PATCH['name']}]: не найдено ни orig-ни patched-состояние для "
                f"{sub['desc']} — функция/кодировка изменились, пересмотреть патч"
            )
        if state == "written":
            changed += 1
            results.append(f"{sub['desc']}: ✎")
        else:
            results.append(f"{sub['desc']}: уже {'откачено' if revert else 'пропатчено'}")

    if changed == len(PATCH["subs"]) or (changed and not revert):
        status = "REVERTED" if revert else "PATCHED"
    else:
        status = "OK"
    print(f"{status} [{PATCH['name']}]: " + " | ".join(results) + f"  @ {binpath}")

    if changed:
        with open(binpath, "wb") as f:
            f.write(data)


if __name__ == "__main__":
    main()