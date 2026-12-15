#!/usr/bin/env python3
"""LolkaXMod: авто-перенакатч после обновления Lolka X.

Standalone-скрипт (только stdlib, Python 3.10+) для хуков пакетных менеджеров:
  - pacman: /etc/pacman.d/hooks/lolkaxmod.hook (PostTransaction на
    opt/lolka-x/bin/lolka-x -> Exec /usr/local/lib/lolkaxmod/apply.py);
  - apt:    /etc/apt/apt.conf.d/99-lolkaxmod (DPkg::Post-Invoke).

Правила (карточка B2):
  - сигнатуры совпали -> заново применяет подстановки из patches.json
    (идемпотентно: уже пропатченные sub-ы пропускаются);
  - сигнатуры не совпали (обновление сменило байты) -> ВСЕГДА exit 0,
    чтобы не ломать pacman/apt; диагностика — stderr, попытка desktop-уведомления
    через notify-send (если доступен), что Lolka X обновился и мод не применён.

Запуск: apply.py [binPath] [patchesJson]
По умолчанию: /opt/lolka-x/bin/lolka-x и patches.json рядом со скриптом
(/usr/local/lib/lolkaxmod/patches.json).
"""

import json
import os
import shutil
import subprocess
import sys

DEFAULT_BIN = "/opt/lolka-x/bin/lolka-x"


def count_all(haystack: "bytes | bytearray", needle: bytes) -> int:
    n = 0
    idx = haystack.find(needle)
    while idx != -1:
        n += 1
        idx = haystack.find(needle, idx + 1)
    return n


def _send_notify(notify_send: str, body: str, uid: int | None = None, gid: int | None = None, env: dict | None = None) -> None:
    kwargs: dict = {
        "timeout": 5,
        "check": False,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if env is not None:
        kwargs["env"] = env
    if uid is not None and gid is not None and os.geteuid() == 0:
        kwargs["user"] = uid
        kwargs["group"] = gid
    subprocess.run([notify_send, "-u", "normal", "LolkaXMod", body], **kwargs)


def notify_incompatible(version: str | None) -> None:
    """Desktop-уведомление о несовместимом обновлении. Никогда не роняет скрипт."""
    notify_send = shutil.which("notify-send")
    if not notify_send:
        return
    body = (
        "Lolka X обновился, сигнатуры патча не совпали — мод не применён. "
        "Обновите LolkaXMod."
    )
    if version:
        body += f" (версия: {version})"
    try:
        # Хук pacman/apt работает от root без user D-Bus: ищем активные /run/user/<uid>/bus.
        if os.geteuid() == 0 and os.path.isdir("/run/user"):
            sent = False
            for name in os.listdir("/run/user"):
                if not name.isdigit():
                    continue
                uid = int(name)
                if uid < 1000:
                    continue
                bus = f"/run/user/{uid}/bus"
                if not os.path.exists(bus):
                    continue
                try:
                    st = os.stat(bus)
                    env = {
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "XDG_RUNTIME_DIR": f"/run/user/{uid}",
                        "DBUS_SESSION_BUS_ADDRESS": f"unix:path={bus}",
                    }
                    _send_notify(notify_send, body, uid=uid, gid=st.st_gid, env=env)
                    sent = True
                except Exception:
                    continue
            if sent:
                return
        _send_notify(notify_send, body)
    except Exception:
        pass


def extract_version(data: bytes) -> str | None:
    """Грубый поиск 'X.Y.Z' в UTF-16LE — только для уведомления."""
    import re

    try:
        text = data.decode("utf-16-le", errors="ignore")
    except Exception:
        return None
    m = re.search(r"(\d{1,3}\.\d{1,3}\.\d{1,3})", text)
    return m.group(1) if m else None


def main() -> int:
    bin_path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_BIN
    script_dir = os.path.dirname(os.path.abspath(__file__))
    patches_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(script_dir, "patches.json")

    # Клиент отсутствует или это symlink — молча выходим, pacman/apt не ломаем.
    if not os.path.isfile(bin_path) or os.path.islink(bin_path):
        print(f"lolkaxmod apply: бинарник недоступен: {bin_path}", file=sys.stderr)
        return 0

    try:
        with open(patches_path, "rb") as f:
            doc = json.loads(f.read())
    except Exception as e:
        print(f"lolkaxmod apply: не удалось прочитать {patches_path}: {e}", file=sys.stderr)
        return 0

    subs = (doc.get("platforms") or {}).get("linux", {}).get("subs") or []
    if not subs:
        print("lolkaxmod apply: в patches.json нет linux-подстановок", file=sys.stderr)
        return 0

    try:
        with open(bin_path, "rb") as f:
            data = f.read()
    except Exception as e:
        print(f"lolkaxmod apply: не удалось прочитать {bin_path}: {e}", file=sys.stderr)
        return 0

    out = bytearray(data)
    applied: list[str] = []
    already: list[str] = []
    incompatible: list[str] = []
    for sub in subs:
        try:
            orig = bytes.fromhex(sub["orig"])
            patched = bytes.fromhex(sub["patched"])
        except Exception:
            incompatible.append(sub.get("id", "?"))
            continue
        n_orig = count_all(out, orig)
        n_patch = count_all(out, patched)
        if n_orig == 1 and n_patch == 0:
            pos = out.find(orig)
            out[pos : pos + len(orig)] = patched
            applied.append(sub.get("id", "?"))
        elif n_patch == 1 and n_orig == 0:
            already.append(sub.get("id", "?"))
        else:
            incompatible.append(sub.get("id", "?"))

    if incompatible:
        version = extract_version(data)
        print(
            "lolkaxmod apply: сигнатуры не совпали с обновлением Lolka X"
            + (f" {version}" if version else "")
            + f" — несовместимые sub-ы: {', '.join(incompatible)}; мод не применён",
            file=sys.stderr,
        )
        notify_incompatible(version)
        return 0

    if applied:
        tmp = bin_path + ".lolkaxmod-apply-tmp"
        try:
            with open(tmp, "wb") as f:
                f.write(out)
            os.chmod(tmp, os.stat(bin_path).st_mode & 0o7777)
            os.replace(tmp, bin_path)
        except Exception as e:
            print(f"lolkaxmod apply: не удалось записать {bin_path}: {e}", file=sys.stderr)
            return 0
        print(f"lolkaxmod apply: перенакатчено {len(applied)}/{len(subs)}: {', '.join(applied)}")
    else:
        print(f"lolkaxmod apply: мод уже применён ({len(already)}/{len(subs)}), изменений нет")
    return 0


if __name__ == "__main__":
    sys.exit(main())