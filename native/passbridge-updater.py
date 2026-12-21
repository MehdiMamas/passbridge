#!/usr/bin/python3
# update host: the extension verifies a release zip, this swaps it into the unpacked extension folder.
# ops: "status" (the folder we can update and the helper version), "install" (zip as base64 plus the version expected)
# and "install-helper" (the helper zip: replaces these scripts in APPDIR).
# it never fetches anything and trusts the zip only as far as the checks below.
import base64
import hashlib
import glob
import io
import json
import os
import shutil
import stat
import struct
import subprocess
import sys
import zipfile

EXT_ID = "pejdijmoenmkgeppbflobdenhhabjlaj"
WINDOWS = os.name == "nt"


def local_appdata(env=None):
    env = os.environ if env is None else env
    return env.get("LOCALAPPDATA") or os.path.expanduser("~/AppData/Local")


def default_appdir(windows=WINDOWS, env=None):
    env = os.environ if env is None else env
    if env.get("PASSBRIDGE_APPDIR"):
        return os.path.expanduser(env["PASSBRIDGE_APPDIR"])
    if windows:
        return os.path.join(local_appdata(env), "PassBridge")
    return os.path.expanduser("~/Library/Application Support/PassBridge")


APPDIR = default_appdir()
SAVED = "updater.json"
SUPPORT = local_appdata() if WINDOWS else os.path.expanduser("~/Library/Application Support")
# same browsers install.sh registers hosts for
BROWSER_DIRS = [
    "Google/Chrome",
    "Google/Chrome Beta",
    "Google/Chrome Dev",
    "Google/Chrome Canary",
    "Microsoft Edge",
    "Chromium",
    "Arc/User Data",
    "Vivaldi",
    "BraveSoftware/*",
]
# the same browsers install.ps1 registers hosts for, under %LOCALAPPDATA%
BROWSER_DIRS_WIN = [
    "Google/Chrome/User Data",
    "Microsoft/Edge/User Data",
    "BraveSoftware/Brave-Browser/User Data",
    "Chromium/User Data",
    "Vivaldi/User Data",
]
UNPACKED = 4  # extensions.settings[id].location for "load unpacked"
MAX_ZIP = 64 * 1024 * 1024
MAX_MSG_BYTES = 96 * 1024 * 1024
MAX_UNCOMPRESSED = 256 * 1024 * 1024
MAX_ENTRIES = 5000


class UpdateError(Exception):
    pass


def manifest_of(folder):
    try:
        with open(os.path.join(folder, "manifest.json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def our_folder(path, key=None):
    # a folder counts when its manifest carries our key (and the same key as `key` when given)
    m = manifest_of(path)
    if not isinstance(m, dict) or not m.get("key"):
        return False
    return key is None or m["key"] == key


def preference_paths(support=None, windows=WINDOWS):
    support = support or SUPPORT
    out = []
    for pattern in BROWSER_DIRS_WIN if windows else BROWSER_DIRS:
        for browser in glob.glob(os.path.join(glob.escape(support), pattern)):
            for name in ("Preferences", "Secure Preferences"):
                # Windows keeps the profiles beside "User Data"'s own files, so "*" is Default, Profile 1 ...
                out += glob.glob(os.path.join(glob.escape(browser), "*", name))
    return out


def find_folders(support=None, windows=WINDOWS):
    """distinct unpacked folders for our id whose manifest carries a key, from every browser profile"""
    found = []
    for prefs in preference_paths(support, windows):
        try:
            with open(prefs, encoding="utf-8") as f:
                data = json.load(f)
            entry = data["extensions"]["settings"][EXT_ID]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if not isinstance(entry, dict) or entry.get("location") != UNPACKED or not isinstance(entry.get("path"), str):
            continue
        path = os.path.realpath(entry["path"])
        if os.path.isdir(path) and our_folder(path) and path not in found:
            found.append(path)
    return found


def saved_folder():
    try:
        with open(os.path.join(APPDIR, SAVED), encoding="utf-8") as f:
            path = json.load(f).get("folder")
    except (OSError, ValueError, AttributeError):
        return None
    return path if isinstance(path, str) and os.path.isdir(path) and our_folder(path) else None


def save_folder(path):
    os.makedirs(APPDIR, exist_ok=True)
    with open(os.path.join(APPDIR, SAVED), "w", encoding="utf-8") as f:
        json.dump({"folder": path}, f)


def choose_folder_windows():
    script = (
        "Add-Type -AssemblyName System.Windows.Forms;"
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog;"
        "$d.Description = 'Choose the PassBridge folder';"
        "$d.ShowNewFolderButton = $false;"
        "$top = New-Object System.Windows.Forms.Form; $top.TopMost = $true;"
        "if ($d.ShowDialog($top) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }"
    )
    r = subprocess.run(
        ["powershell", "-NoProfile", "-STA", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        timeout=300,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    path = r.stdout.strip()
    return os.path.realpath(path) if r.returncode == 0 and path else None


def choose_folder():
    if WINDOWS:
        return choose_folder_windows()
    r = subprocess.run(
        ["osascript", "-e", 'POSIX path of (choose folder with prompt "Choose the PassBridge folder")'],
        capture_output=True,
        text=True,
        timeout=300,
    )
    path = r.stdout.strip()
    return os.path.realpath(path) if r.returncode == 0 and path else None


def locate(ask=False, support=None, chooser=None):
    """the folder to update, or None. asks with a folder picker only when `ask` and nothing else fits"""
    saved = saved_folder()
    if saved:
        return os.path.realpath(saved)
    found = find_folders(support)
    if len(found) == 1:
        return found[0]
    if not ask:
        return None
    picked = (chooser or choose_folder)()
    picked = os.path.realpath(picked) if picked else None
    if not picked or not os.path.isdir(picked) or not our_folder(picked):
        raise UpdateError("That folder isn't a PassBridge install.")
    save_folder(picked)
    return picked


def safe_extract(zip_bytes, dest):
    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    except zipfile.BadZipFile:
        raise UpdateError("The update isn't a valid zip.")
    root = os.path.realpath(dest)
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ENTRIES:
            raise UpdateError("The update has too many files.")
        declared_total = 0
        for info in infos:
            name = info.filename
            parts = name.replace("\\", "/").split("/")
            if name.startswith(("/", "\\")) or ".." in parts or (len(name) > 1 and name[1] == ":"):
                raise UpdateError("The update has an unsafe path.")
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode):
                raise UpdateError("The update contains a link.")
            if os.path.commonpath([root, os.path.realpath(os.path.join(root, name))]) != root:
                raise UpdateError("The update has an unsafe path.")
            declared_total += info.file_size
            if declared_total > MAX_UNCOMPRESSED:
                raise UpdateError("The update is too large when extracted.")
        written_total = 0
        for info in infos:
            target = os.path.join(root, info.filename)
            if info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info) as src, open(target, "wb") as out:
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    written_total += len(chunk)
                    if written_total > MAX_UNCOMPRESSED:
                        raise UpdateError("The update is too large when extracted.")
                    out.write(chunk)
            if (info.external_attr >> 16) & 0o111:
                os.chmod(target, 0o755)


def overlay(src, dest):
    """make dest hold exactly src's files, writing into the existing folder (works while files are open elsewhere)"""
    keep = set()
    for base, dirs, files in os.walk(src):
        rel = os.path.relpath(base, src)
        target = dest if rel == "." else os.path.join(dest, rel)
        os.makedirs(target, exist_ok=True)
        for name in files:
            keep.add(os.path.normpath(os.path.join(target, name)))
            shutil.copyfile(os.path.join(base, name), os.path.join(target, name))
    for base, dirs, files in os.walk(dest, topdown=False):
        for name in files:
            path = os.path.normpath(os.path.join(base, name))
            if path not in keep:
                os.remove(path)
        for name in dirs:
            path = os.path.join(base, name)
            if not os.listdir(path):
                os.rmdir(path)


def swap(folder, zip_bytes, version):
    folder = folder.rstrip("/\\" if WINDOWS else "/")
    old_manifest = manifest_of(folder)
    if not old_manifest or not old_manifest.get("key"):
        raise UpdateError("The current folder has no manifest key.")
    tmp = folder + ".passbridge-new"
    old = folder + ".passbridge-old"
    for stale in (tmp, old):
        if os.path.lexists(stale):
            shutil.rmtree(stale, ignore_errors=True)
    os.makedirs(tmp)
    moved = False
    inplace = False
    try:
        safe_extract(zip_bytes, tmp)
        new_manifest = manifest_of(tmp)
        if not new_manifest or new_manifest.get("key") != old_manifest["key"]:
            raise UpdateError("The update isn't signed for this install (key differs).")
        if new_manifest.get("version") != version:
            raise UpdateError("The update has a different version than expected.")
        try:
            os.rename(folder, old)
        except OSError:
            if not WINDOWS:
                raise
            # Chrome holds files open in the folder, so it can't be renamed: back it up, then overwrite in place
            shutil.copytree(folder, old)
            inplace = True
            overlay(tmp, folder)
            shutil.rmtree(tmp, ignore_errors=True)
        else:
            moved = True
            os.rename(tmp, folder)
    except BaseException as exc:
        if inplace:
            try:
                overlay(old, folder)
                shutil.rmtree(old, ignore_errors=True)
            except OSError:
                pass
        elif moved:
            shutil.rmtree(folder, ignore_errors=True)
            os.rename(old, folder)
        shutil.rmtree(tmp, ignore_errors=True)
        if isinstance(exc, UpdateError):
            raise
        raise UpdateError(f"Install failed: {exc}") from exc
    shutil.rmtree(old, ignore_errors=True)


HELPER_VERSION_FILE = "helper-version"


def helper_version():
    try:
        with open(os.path.join(APPDIR, HELPER_VERSION_FILE), encoding="utf-8") as f:
            return f.read().strip() or None
    except OSError:
        return None


def run_installer(root):
    """re-register the hosts from the new helper folder; install.sh / install.ps1 ask nothing"""
    if WINDOWS:
        cmd = ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", os.path.join(root, "install.ps1")]
    else:
        cmd = ["/bin/sh", os.path.join(root, "install.sh")]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if r.returncode != 0:
        raise UpdateError("The helper installer failed.")


def install_helper(zip_bytes, version, installer=None):
    import tempfile

    tmp = tempfile.mkdtemp(prefix="pb-helper-")
    try:
        safe_extract(zip_bytes, tmp)
        root = tmp
        entries = [e for e in os.listdir(tmp) if not e.startswith(".")]
        if len(entries) == 1 and os.path.isdir(os.path.join(tmp, entries[0])):
            root = os.path.join(tmp, entries[0])
        try:
            with open(os.path.join(root, "VERSION"), encoding="utf-8") as f:
                got = f.read().strip()
        except OSError:
            raise UpdateError("The helper update has no VERSION file.")
        if got != version:
            raise UpdateError("The helper update has a different version than expected.")
        scripts = sorted(n for n in os.listdir(root) if n.endswith(".py") and os.path.isfile(os.path.join(root, n)))
        if not scripts:
            raise UpdateError("The helper update has no scripts.")
        os.makedirs(APPDIR, exist_ok=True)
        new_hosts = [n for n in scripts if not os.path.exists(os.path.join(APPDIR, n))]
        # this script last: the running copy is already loaded, the others are free
        scripts.sort(key=lambda n: n == os.path.basename(__file__))
        for name in scripts:
            dest = os.path.join(APPDIR, name)
            part = dest + ".new"
            shutil.copyfile(os.path.join(root, name), part)
            os.chmod(part, 0o755)
            os.replace(part, dest)
        # a new code reader app needs the installer even when no host script is new; install.sh writes code-reader.sha
        new_reader = False
        reader_zip = os.path.join(root, "code-reader.zip")
        if os.path.isfile(reader_zip):
            with open(reader_zip, "rb") as f:
                have = hashlib.sha256(f.read()).hexdigest()
            try:
                with open(os.path.join(APPDIR, "code-reader.sha"), encoding="utf-8") as f:
                    new_reader = f.read().strip() != have
            except OSError:
                new_reader = True
        # the Windows reader files: a changed or missing copy in the app folder needs the installer too
        for name in ("code-reader.ps1", "code-reader.json"):
            src = os.path.join(root, name)
            if not os.path.isfile(src):
                continue
            with open(src, "rb") as f:
                want = hashlib.sha256(f.read()).hexdigest()
            try:
                with open(os.path.join(APPDIR, name), "rb") as f:
                    new_reader = new_reader or hashlib.sha256(f.read()).hexdigest() != want
            except OSError:
                new_reader = True
        if new_hosts or new_reader:
            (installer or run_installer)(root)
        with open(os.path.join(APPDIR, HELPER_VERSION_FILE), "w", encoding="utf-8") as f:
            f.write(version)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def handle(msg, support=None, chooser=None, installer=None):
    op = msg.get("op") if isinstance(msg, dict) else None
    try:
        if op == "status":
            return {"ok": True, "folder": locate(False, support), "helperVersion": helper_version()}
        if op == "install-helper":
            version = msg.get("version")
            if not isinstance(version, str) or not version or not isinstance(msg.get("zip"), str):
                raise UpdateError("Bad request.")
            try:
                data = base64.b64decode(msg["zip"], validate=True)
            except ValueError:
                raise UpdateError("Bad request.")
            if len(data) > MAX_ZIP:
                raise UpdateError("The update is too large.")
            install_helper(data, version, installer)
            return {"ok": True, "helperVersion": version}
        if op == "install":
            version = msg.get("version")
            if not isinstance(version, str) or not version or not isinstance(msg.get("zip"), str):
                raise UpdateError("Bad request.")
            try:
                data = base64.b64decode(msg["zip"], validate=True)
            except ValueError:
                raise UpdateError("Bad request.")
            if len(data) > MAX_ZIP:
                raise UpdateError("The update is too large.")
            folder = locate(True, support, chooser)
            if not folder:
                raise UpdateError("Couldn't find the PassBridge folder.")
            swap(folder, data, version)
            return {"ok": True, "folder": folder}
        return {"ok": False, "error": "unknown op"}
    except UpdateError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": f"Update failed: {exc}"}


def send(obj):
    b = json.dumps(obj).encode()
    sys.stdout.buffer.write(struct.pack("<I", len(b)) + b)
    sys.stdout.buffer.flush()


def main():
    if WINDOWS:
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        sys.exit(0)
    (n,) = struct.unpack("<I", raw)
    if n == 0 or n > MAX_MSG_BYTES:
        send({"ok": False, "error": "The request is too large."})
        sys.exit(0)
    try:
        msg = json.loads(sys.stdin.buffer.read(n))
    except ValueError:
        msg = None
    send(handle(msg))


if __name__ == "__main__":
    main()
