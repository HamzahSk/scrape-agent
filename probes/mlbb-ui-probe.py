#!/usr/bin/env python3
"""Tahap 2 riset MLBB: otomasi UI OCR-guided dari dialog birthday sampai
lobby, lalu cari pemain target dan buka profilnya.

Batasan keras: TIDAK membuat akun, TIDAK connect email/temp mail, TIDAK
login akun apa pun, TIDAK mengirim friend request / pesan. Role guest
dibuat otomatis oleh game sendiri. Bila profil hanya bisa dibuka setelah
add friend, berhenti dan laporkan (jangan tap Add).
"""
import csv
import io
import os
import re
import subprocess
import sys
import time

OUT = os.environ.get("OUT_DIR", "/tmp/mlbb-out")
PKG = os.environ.get("MLBB_PACKAGE", "com.mobile.legends")
TARGET_ID = os.environ.get("TARGET_ID", "1020058195")
TARGET_ZONE = os.environ.get("TARGET_ZONE", "13091")
TARGET_NAME = os.environ.get("TARGET_NAME", "mana_ketehek")
os.makedirs(OUT, exist_ok=True)

step_no = 0


def sh(*args, timeout=60):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout)


def adb(*args, timeout=60):
    return sh("adb", *args, timeout=timeout)


def tap(x, y, label=""):
    print(f"  TAP {label} @ {int(x)},{int(y)}", flush=True)
    adb("shell", "input", "tap", str(int(x)), str(int(y)))
    time.sleep(2)


def swipe(x1, y1, x2, y2, ms=600):
    adb("shell", "input", "swipe", str(int(x1)), str(int(y1)),
        str(int(x2)), str(int(y2)), str(ms))
    time.sleep(2)


def key(code):
    adb("shell", "input", "keyevent", str(code))
    time.sleep(1)


def type_text(text):
    # adb input text: spasi harus %s
    adb("shell", "input", "text", text.replace(" ", "%s"))
    time.sleep(2)


def screenshot(name):
    path = os.path.join(OUT, name)
    with open(path, "wb") as fh:
        subprocess.run(["adb", "exec-out", "screencap", "-p"],
                       stdout=fh, timeout=60)
    return path


def ocr(path):
    """Return (full_text_lower, words) words=[(text,x,y,w,h,conf)]"""
    try:
        res = sh("tesseract", path, "stdout", "--psm", "11", "tsv", timeout=120)
    except Exception as e:  # noqa: BLE001
        print(f"  OCR gagal: {e}", flush=True)
        return "", []
    words = []
    reader = csv.DictReader(io.StringIO(res.stdout), delimiter="\t",
                            quoting=csv.QUOTE_NONE)
    for row in reader:
        try:
            text = (row.get("text") or "").strip()
            conf = float(row.get("conf") or -1)
            if not text or conf < 30:
                continue
            words.append((text, int(row["left"]), int(row["top"]),
                          int(row["width"]), int(row["height"]), conf))
        except (ValueError, KeyError, TypeError):
            continue
    full = " ".join(w[0] for w in words).lower()
    return full, words


def find(words, *phrases):
    """Cari frasa (1+ kata) di hasil OCR; return (cx, cy) atau None."""
    lowered = [re.sub(r"[^a-z0-9]", "", w[0].lower()) for w in words]
    for phrase in phrases:
        parts = [re.sub(r"[^a-z0-9]", "", p) for p in phrase.lower().split()]
        parts = [p for p in parts if p]
        if not parts:
            continue
        for i in range(len(lowered) - len(parts) + 1):
            if lowered[i:i + len(parts)] == parts:
                sel = words[i:i + len(parts)]
                cx = (sel[0][1] + sel[-1][1] + sel[-1][3]) / 2
                cy = (sel[0][2] + sel[0][4] / 2)
                return cx, cy
    return None


def snap_ocr(label):
    global step_no
    step_no += 1
    name = f"step-{step_no:02d}-{label}.png"
    path = screenshot(name)
    text, words = ocr(path)
    print(f"[{name}] OCR: {text[:400]}", flush=True)
    with open(os.path.join(OUT, "ocr-log.txt"), "a") as fh:
        fh.write(f"\n=== {name} ===\n{text}\n")
    return text, words, path


def dismiss_system(text, words):
    """Dialog ANR / hint fullscreen. Return True bila ada yang di-tap."""
    if "responding" in text:
        pos = find(words, "wait")
        if pos:
            tap(*pos, label="ANR Wait")
            return True
    if "viewing full screen" in text or "got it" in text:
        pos = find(words, "got it")
        if pos:
            tap(*pos, label="Got it")
            return True
    return False


LOBBY_KEYS = ["ranked", "classic", "heroes", "hero", "shop", "friends",
              "preparation", "arcade", "brawl", "events", "inventory"]


def is_lobby(text):
    hits = [k for k in LOBBY_KEYS if k in text]
    return len(hits) >= 3, hits


def main():
    start = time.time()
    print("Launch MLBB...", flush=True)
    adb("logcat", "-c")
    print(adb("shell", "monkey", "-p", PKG, "-c",
              "android.intent.category.LAUNCHER", "1").stdout[-300:])

    lobby = False
    same = 0
    last_text = ""
    name_typed = False
    # Maks ~14 menit fase menuju lobby.
    for i in range(48):
        time.sleep(18 if i == 0 else 10)
        text, words, _ = snap_ocr("boot" if i == 0 else "nav")
        pid = adb("shell", "pidof", PKG).stdout.strip()
        print(f"  pid={pid or '-'} elapsed={int(time.time()-start)}s", flush=True)
        if not pid:
            print("  Proses game mati, relaunch...", flush=True)
            adb("shell", "monkey", "-p", PKG, "-c",
                "android.intent.category.LAUNCHER", "1")
            continue
        if dismiss_system(text, words):
            continue
        ok, hits = is_lobby(text)
        if ok:
            print(f"  LOBBY terdeteksi: {hits}", flush=True)
            lobby = True
            break
        # Layar loading / extracting / download resource: tunggu.
        if any(k in text for k in ["extracting", "loading", "downloading",
                                   "checking", "updating"]) and \
                not find(words, "continue"):
            print("  masih loading, tunggu...", flush=True)
            continue
        # Buat nama karakter (bila diminta) — nama acak probe, bukan akun.
        if not name_typed and any(k in text for k in
                                  ["nickname", "your name", "enter name",
                                   "create your", "name your"]):
            pos = find(words, "nickname", "name")
            # Tap area input di tengah layar lalu ketik.
            tap(960, 430, label="input nama (tengah)")
            type_text("RockyProbe26")
            name_typed = True
            snap_ocr("name-typed")
            continue
        # Tombol-tombol umum, urutan prioritas.
        acted = False
        for label in ["continue", "skip", "confirm", "start game", "start",
                      "enter game", "play", "next", "ok", "claim",
                      "close", "later", "not now", "agree", "accept"]:
            pos = find(words, label)
            if pos:
                # Hindari tap "close app" dialog ANR.
                if label == "close" and "responding" in text:
                    continue
                tap(*pos, label=label)
                acted = True
                break
        if acted:
            same = 0
            continue
        # Tidak ada tombol dikenali.
        if text == last_text:
            same += 1
        else:
            same = 0
            last_text = text
        print(f"  tidak ada aksi dikenali (same={same})", flush=True)
        if same == 2:
            # Mungkin tutorial battle: gerak joystick + serang.
            print("  coba gerak joystick + attack (tutorial?)", flush=True)
            swipe(320, 650, 520, 650, 1500)
            for _ in range(6):
                tap(1720, 700, label="attack?")
                time.sleep(1)
            swipe(320, 650, 320, 450, 1500)
            for _ in range(6):
                tap(1720, 700, label="attack?")
                time.sleep(1)
        elif same >= 4:
            print("  coba Back", flush=True)
            key(4)
            same = 0

    snap_ocr("after-nav")
    if not lobby:
        print("RESULT: belum sampai lobby", flush=True)
        return 0

    # --- Dari lobby: cari target lewat Friends/search ---
    time.sleep(5)
    text, words, _ = snap_ocr("lobby")
    dismiss_system(text, words)
    pos = find(words, "friends", "friend")
    if pos:
        tap(*pos, label="Friends")
    else:
        # Ikon friends biasanya kanan atas / kanan tengah lobby MLBB.
        tap(1830, 120, label="ikon kanan-atas (friends?)")
    time.sleep(6)
    text, words, _ = snap_ocr("friends")
    dismiss_system(text, words)
    # Tab add/search friend.
    for label in ["add friends", "add friend", "search", "find"]:
        pos = find(words, label)
        if pos:
            tap(*pos, label=label)
            break
    time.sleep(5)
    text, words, _ = snap_ocr("search-screen")
    # Tap kolom pencarian (OCR hint) lalu ketik ID target.
    pos = find(words, "search", "enter", "id", "nickname")
    if pos:
        tap(*pos, label="kolom search")
    else:
        tap(960, 200, label="kolom search (tebakan atas)")
    time.sleep(3)
    type_text(TARGET_ID)
    snap_ocr("search-typed")
    key(66)  # Enter
    time.sleep(8)
    text, words, _ = snap_ocr("search-result")
    dismiss_system(text, words)
    # Tap hasil: nickname target bila terbaca; JANGAN tap tombol Add.
    pos = find(words, TARGET_NAME, "mana")
    if pos:
        tap(pos[0], pos[1], label="hasil nickname")
    else:
        print("  nickname tidak terbaca OCR di hasil search", flush=True)
        # Tap area kiri hasil pertama (avatar/nama), hindari tombol Add kanan.
        tap(500, 400, label="hasil pertama (kiri)")
    time.sleep(8)
    text, words, _ = snap_ocr("profile-1")
    dismiss_system(text, words)
    # Scroll profil untuk statistik/hero/skin.
    for n in range(1, 4):
        swipe(960, 700, 960, 300, 800)
        time.sleep(4)
        snap_ocr(f"profile-scroll-{n}")
    print("RESULT: fase search/profil selesai, lihat screenshot", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
