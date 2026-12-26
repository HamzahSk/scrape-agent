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


SCREEN = [1920, 864]


def _ocr_tsv(path):
    res = sh("tesseract", path, "stdout", "--psm", "11", "tsv", timeout=120)
    factor = 2 if ".half." in path else 1
    words = []
    reader = csv.DictReader(io.StringIO(res.stdout), delimiter="\t",
                            quoting=csv.QUOTE_NONE)
    for row in reader:
        try:
            text = (row.get("text") or "").strip()
            conf = float(row.get("conf") or -1)
            if not text or conf < 10:
                continue
            words.append((text, int(row["left"]) * factor,
                          int(row["top"]) * factor,
                          int(row["width"]) * factor,
                          int(row["height"]) * factor, conf))
        except (ValueError, KeyError, TypeError):
            continue
    return words


def ocr(path):
    """OCR dua pass: normal + invert (teks putih di atas biru/gelap)."""
    try:
        from PIL import Image, ImageOps
        img = Image.open(path)
        SCREEN[0], SCREEN[1] = img.size
        half = img.convert("RGB").resize((img.width // 2, img.height // 2))
        half.save(path + ".half.png")
        inv = path + ".half.inv.png"
        ImageOps.invert(half).save(inv)
        # Teks putih di dialog biru: threshold terang -> hitam di putih.
        thr = half.convert("L").point(lambda v: 0 if v > 165 else 255)
        thr.save(path + ".half.thr.png")
    except Exception as e:  # noqa: BLE001
        print(f"  PIL gagal: {e}", flush=True)
        inv = None
    words = []
    seen = set()
    for candidate in [path + ".half.png", inv, path + ".half.thr.png"]:
        if not candidate:
            continue
        try:
            for w in _ocr_tsv(candidate):
                key = (w[0].lower(), w[1] // 20, w[2] // 20)
                if key not in seen:
                    seen.add(key)
                    words.append(w)
        except Exception as e:  # noqa: BLE001
            print(f"  OCR gagal: {e}", flush=True)
    for tmp in [path + ".half.png", inv, path + ".half.thr.png"]:
        try:
            if tmp:
                os.unlink(tmp)
        except OSError:
            pass
    full = " ".join(w[0] for w in words).lower()
    return full, words


def blue_center_ratio(path):
    """Proporsi piksel biru terang di tengah layar (hint fullscreen)."""
    try:
        from PIL import Image
        img = Image.open(path).convert("RGB")
        w, h = img.size
        crop = img.crop((int(w * .35), int(h * .1), int(w * .65), int(h * .5)))
        px = list(crop.resize((60, 40)).getdata())
        blue = sum(1 for r, g, b in px if b > 180 and g > 90 and r < 90)
        return blue / max(len(px), 1)
    except Exception:  # noqa: BLE001
        return 0.0


def tap_rel(fx, fy, label=""):
    tap(SCREEN[0] * fx, SCREEN[1] * fy, label=label)


def find(words, *phrases, min_y=0):
    """Cari frasa (1+ kata) di hasil OCR; return (cx, cy) atau None."""
    lowered = [re.sub(r"[^a-z0-9]", "", w[0].lower()) for w in words]
    for phrase in phrases:
        parts = [re.sub(r"[^a-z0-9]", "", p) for p in phrase.lower().split()]
        parts = [p for p in parts if p]
        if not parts:
            continue
        for i in range(len(lowered) - len(parts) + 1):
            if lowered[i:i + len(parts)] == parts and words[i][2] >= min_y:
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


def dismiss_system(text, words, path=None):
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
    if path and blue_center_ratio(path) > 0.35:
        tap_rel(0.61, 0.47, label="Got it (deteksi biru)")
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
    birthday_tried = 0
    sparse_count = 0
    # Maks ~14 menit fase menuju lobby.
    for i in range(48):
        time.sleep(30 if i == 0 else 6)
        text, words, shot = snap_ocr("boot" if i == 0 else "nav")
        pid = adb("shell", "pidof", PKG).stdout.strip()
        print(f"  pid={pid or '-'} elapsed={int(time.time()-start)}s", flush=True)
        if not pid:
            print("  Proses game mati, relaunch...", flush=True)
            adb("shell", "monkey", "-p", PKG, "-c",
                "android.intent.category.LAUNCHER", "1")
            continue
        if dismiss_system(text, words, shot):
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
            tap_rel(0.5, 0.5, label="input nama (tengah)")
            type_text("RockyProbe26")
            name_typed = True
            snap_ocr("name-typed")
            continue
        # Dialog birthday: OCR sering gagal di teks putih/biru; layar
        # sparse setelah loading hampir pasti dialog ini (koordinat dikenal
        # dari screenshot tahap 1/2: dropdown tengah, Continue bawah).
        if birthday_tried < 1 and (("birthday" in text) or
                (len(text) < 60 and time.time() - start > 80)):
            birthday_tried += 1
            print(f"  birthday attempt {birthday_tried}: tap dropdown", flush=True)
            tap_rel(0.5, 0.5, label="birthday dropdown")
            time.sleep(4)
            text, words, shot = snap_ocr("birthday-picker")
            # Picker default 01-01-1970 (dewasa). Tutup picker dengan tap
            # panah dropdown lagi agar tombol Continue terlihat.
            tap_rel(0.59, 0.5, label="tutup birthday picker")
            time.sleep(3)
            text, words, shot = snap_ocr("birthday-picked")
            pos = find(words, "confirm", "continue", "done", "ok", min_y=SCREEN[1]*0.55)
            if pos:
                tap(*pos, label="birthday confirm")
            else:
                tap_rel(0.5, 0.72, label="birthday Continue (koordinat)")
            time.sleep(6)
            continue
        # Dialog User Agreement: kata Accept di tombol emas sering tak
        # terbaca OCR; koordinatnya dikenal dari screenshot.
        if "user agreement" in text and "decline" in text:
            tap_rel(0.595, 0.826, label="Accept (koordinat)")
            time.sleep(6)
            continue
        # Layar sparse (dialog biru OCR gagal): tombol emas biasanya
        # Accept kanan-bawah / Continue tengah-bawah.
        if len(text) < 60 and birthday_tried >= 1:
            sparse_taps = [(0.595, 0.826), (0.5, 0.72), (0.5, 0.826)]
            fx, fy = sparse_taps[sparse_count % len(sparse_taps)]
            sparse_count += 1
            tap_rel(fx, fy, label="sparse fallback (Accept/Continue?)")
            time.sleep(5)
            continue
        # Tombol-tombol umum, urutan prioritas.
        acted = False
        for label in ["continue", "skip", "confirm", "start game", "start",
                      "enter game", "play", "next", "ok", "claim",
                      "close", "later", "not now", "agree", "accept"]:
            pos = find(words, label, min_y=SCREEN[1]*0.35)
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
        if same == 2 and any(k in text for k in
                             ["attack", "skill", "move", "tutorial",
                              "enemy", "minion", "turret"]):
            # Mungkin tutorial battle: gerak joystick + serang.
            print("  coba gerak joystick + attack (tutorial?)", flush=True)
            swipe(SCREEN[0]*.17, SCREEN[1]*.75, SCREEN[0]*.27, SCREEN[1]*.75, 1500)
            for _ in range(6):
                tap_rel(0.9, 0.81, label="attack?")
                time.sleep(1)
            swipe(SCREEN[0]*.17, SCREEN[1]*.75, SCREEN[0]*.17, SCREEN[1]*.52, 1500)
            for _ in range(6):
                tap_rel(0.9, 0.81, label="attack?")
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
    text, words, shot = snap_ocr("lobby")
    dismiss_system(text, words, shot)
    pos = find(words, "friends", "friend")
    if pos:
        tap(*pos, label="Friends")
    else:
        # Ikon friends biasanya kanan atas / kanan tengah lobby MLBB.
        tap_rel(0.95, 0.14, label="ikon kanan-atas (friends?)")
    time.sleep(6)
    text, words, shot = snap_ocr("friends")
    dismiss_system(text, words, shot)
    # Tab add/search friend.
    for label in ["add friends", "add friend", "search", "find"]:
        pos = find(words, label)
        if pos:
            tap(*pos, label=label)
            break
    time.sleep(5)
    text, words, shot = snap_ocr("search-screen")
    # Tap kolom pencarian (OCR hint) lalu ketik ID target.
    pos = find(words, "search", "enter", "id", "nickname")
    if pos:
        tap(*pos, label="kolom search")
    else:
        tap_rel(0.5, 0.23, label="kolom search (tebakan atas)")
    time.sleep(3)
    type_text(TARGET_ID)
    snap_ocr("search-typed")
    key(66)  # Enter
    time.sleep(8)
    text, words, shot = snap_ocr("search-result")
    dismiss_system(text, words, shot)
    # Tap hasil: nickname target bila terbaca; JANGAN tap tombol Add.
    pos = find(words, TARGET_NAME, "mana")
    if pos:
        tap(pos[0], pos[1], label="hasil nickname")
    else:
        print("  nickname tidak terbaca OCR di hasil search", flush=True)
        # Tap area kiri hasil pertama (avatar/nama), hindari tombol Add kanan.
        tap_rel(0.26, 0.46, label="hasil pertama (kiri)")
    time.sleep(8)
    text, words, shot = snap_ocr("profile-1")
    dismiss_system(text, words, shot)
    # Scroll profil untuk statistik/hero/skin.
    for n in range(1, 4):
        swipe(SCREEN[0]*.5, SCREEN[1]*.81, SCREEN[0]*.5, SCREEN[1]*.35, 800)
        time.sleep(4)
        snap_ocr(f"profile-scroll-{n}")
    print("RESULT: fase search/profil selesai, lihat screenshot", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
