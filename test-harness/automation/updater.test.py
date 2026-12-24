# the macOS update host: zip checks, folder swap with rollback, and folder lookup in a fake browser tree
import base64
import importlib.util
import io
import json
import os
import struct
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HOST = ROOT / "native" / "passbridge-updater.py"
TMP = tempfile.mkdtemp(prefix="pb-updater-")
os.environ["PASSBRIDGE_APPDIR"] = os.path.join(TMP, "app")
spec = importlib.util.spec_from_file_location("updater", HOST)
up = importlib.util.module_from_spec(spec)
spec.loader.exec_module(up)
results = []


def ok(name, cond, detail=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else " -> " + str(detail)))


def forget():
    try:
        os.remove(os.path.join(TMP, "app", "updater.json"))
    except OSError:
        pass


def make_zip(entries):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for item in entries:
            if isinstance(item, zipfile.ZipInfo):
                z.writestr(item, "target")
            else:
                z.writestr(item[0], item[1])
    return buf.getvalue()


def manifest(version, key="KEY"):
    return json.dumps({"version": version, "key": key})


def install_dir(name, version="1.0.0", key="KEY"):
    d = Path(TMP) / name
    d.mkdir(parents=True)
    (d / "manifest.json").write_text(manifest(version, key))
    (d / "old.txt").write_text("old")
    return d


def req(zip_bytes, version):
    return {"op": "install", "zip": base64.b64encode(zip_bytes).decode(), "version": version}


def run(folder, zip_bytes, version):
    forget()
    # an injected chooser stands in for the osascript picker
    return up.handle(req(zip_bytes, version), support=os.path.join(TMP, "nobrowsers"), chooser=lambda: str(folder))


good = make_zip([("manifest.json", manifest("2.0.0")), ("src/a.js", "new")])

# good install
d = install_dir("good")
r = run(d, good, "2.0.0")
ok("install: a good zip replaces the folder", r.get("ok") and (d / "src/a.js").exists() and not (d / "old.txt").exists(), r)
ok("install: no old or temp folder is left", not os.path.exists(str(d) + ".passbridge-old") and not os.path.exists(str(d) + ".passbridge-new"))
saved = os.path.join(TMP, "app", "updater.json")
ok("install: the picked folder is remembered", os.path.exists(saved) and json.load(open(saved))["folder"] == os.path.realpath(d), (r, os.path.exists(saved)))

# zip-slip, absolute, symlink
for label, z in {
    "zip-slip (..)": make_zip([("manifest.json", manifest("2.0.0")), ("../evil.txt", "x")]),
    "absolute path": make_zip([("manifest.json", manifest("2.0.0")), ("/tmp/pb-evil.txt", "x")]),
}.items():
    d = install_dir("bad-" + label.split()[0])
    r = run(d, z, "2.0.0")
    ok(f"install: {label} is refused and the folder is untouched", not r["ok"] and (d / "old.txt").exists() and not (Path(TMP) / "evil.txt").exists(), r)
link = zipfile.ZipInfo("src/link")
link.external_attr = (0o120777 << 16)
d = install_dir("bad-symlink")
r = run(d, make_zip([("manifest.json", manifest("2.0.0")), link]), "2.0.0")
ok("install: a symlink entry is refused and the folder is untouched", not r["ok"] and (d / "old.txt").exists(), r)

# wrong key, wrong version
d = install_dir("wrongkey")
r = run(d, make_zip([("manifest.json", manifest("2.0.0", "OTHER"))]), "2.0.0")
ok("install: a different manifest key is refused", not r["ok"] and "key" in r["error"] and (d / "old.txt").exists(), r)
d = install_dir("wrongver")
r = run(d, good, "3.0.0")
ok("install: a different version is refused", not r["ok"] and "version" in r["error"] and (d / "old.txt").exists(), r)
d = install_dir("notzip")
r = up.handle(req(b"not a zip", "2.0.0"), support=TMP, chooser=lambda: str(d))
ok("install: a non-zip is refused", not r["ok"] and (d / "old.txt").exists(), r)

# zip-bomb limits: too many entries and oversized extracted content
old_max_entries = up.MAX_ENTRIES
up.MAX_ENTRIES = 1
try:
    d = install_dir("too-many-entries")
    r = run(d, good, "2.0.0")
    ok("install: a zip with too many entries is refused", not r["ok"] and "too many" in r["error"] and (d / "old.txt").exists(), r)
finally:
    up.MAX_ENTRIES = old_max_entries

old_max_uncompressed = up.MAX_UNCOMPRESSED
up.MAX_UNCOMPRESSED = 10
try:
    d = install_dir("too-large-extracted")
    r = run(d, good, "2.0.0")
    ok("install: a zip exceeding extracted size limit is refused", not r["ok"] and "too large" in r["error"] and (d / "old.txt").exists(), r)
finally:
    up.MAX_UNCOMPRESSED = old_max_uncompressed

# rollback when the final rename fails
d = install_dir("rollback")
real_rename = os.rename
calls = []


def flaky(a, b, *args, **kw):
    calls.append((a, b))
    if len(calls) == 2:
        raise OSError("disk says no")
    return real_rename(a, b, *args, **kw)


up.os.rename = flaky
try:
    r = run(d, good, "2.0.0")
finally:
    up.os.rename = real_rename
ok("install: a failed swap puts the old folder back", not r["ok"] and (d / "old.txt").exists() and (d / "manifest.json").exists(), r)
ok("install: rollback leaves no temp folder", not os.path.exists(str(d) + ".passbridge-new") and not os.path.exists(str(d) + ".passbridge-old"))

# folder lookup in a fake Support tree
support = Path(TMP) / "support"


def profile(browser, profile_name, ext_path, location=4, file="Preferences", ext_id=up.EXT_ID):
    # Windows browsers keep profiles under "User Data"; macOS ones sit directly in the browser folder
    p = support / browser / ("User Data" if up.WINDOWS else "") / profile_name
    p.mkdir(parents=True, exist_ok=True)
    (p / file).write_text(json.dumps({"extensions": {"settings": {ext_id: {"path": str(ext_path), "location": location}}}}))


a = install_dir("ext-a")
b = install_dir("ext-b")
nokey = Path(TMP) / "ext-nokey"
nokey.mkdir()
(nokey / "manifest.json").write_text(json.dumps({"version": "1"}))
profile("Google/Chrome", "Default", a)
profile("Google/Chrome", "Profile 1", a, file="Secure Preferences")
ok("lookup: the same folder in two profiles is one folder", up.find_folders(str(support)) == [os.path.realpath(a)], up.find_folders(str(support)))
profile("BraveSoftware/Brave-Browser", "Default", b)
ok("lookup: two different folders are both listed", sorted(up.find_folders(str(support))) == sorted([os.path.realpath(a), os.path.realpath(b)]))
forget()
ok("lookup: status with two folders and no saved one finds none", up.handle({"op": "status"}, support=str(support))["folder"] is None)
forget()
profile("BraveSoftware/Brave-Browser", "Default", b, location=1)
ok("lookup: a non-unpacked entry is ignored", up.find_folders(str(support)) == [os.path.realpath(a)])
profile("Microsoft Edge", "Default", a, ext_id="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
profile("Vivaldi", "Default", nokey)
ok("lookup: other ids and folders without our key are ignored", up.find_folders(str(support)) == [os.path.realpath(a)])
ok("lookup: status returns the single folder", up.handle({"op": "status"}, support=str(support)) == {"ok": True, "folder": os.path.realpath(a), "helperVersion": None})
r = up.handle(req(good, "2.0.0"), support=str(support), chooser=lambda: (_ for _ in ()).throw(AssertionError("asked")))
ok("lookup: a single folder installs without asking", r.get("ok") and (a / "src/a.js").exists(), r)
try:
    up.locate(True, str(Path(TMP) / "empty"), chooser=lambda: str(nokey))
    ok("lookup: a picked folder without our key is refused", False)
except up.UpdateError:
    ok("lookup: a picked folder without our key is refused", True)

# Windows paths, run on any OS by passing the platform in
winroot = Path(TMP) / "localappdata"
ok("windows: appdir is %LOCALAPPDATA%\\PassBridge", up.default_appdir(True, {"LOCALAPPDATA": "C:\\L"}) == os.path.join("C:\\L", "PassBridge"))
ok("windows: PASSBRIDGE_APPDIR still overrides", up.default_appdir(True, {"LOCALAPPDATA": "C:\\L", "PASSBRIDGE_APPDIR": "/x/y"}) == "/x/y")
ok("mac: appdir is unchanged", up.default_appdir(False, {}) == os.path.expanduser("~/Library/Application Support/PassBridge"))
wa = install_dir("win-a")
wb = install_dir("win-b")
for browser, name in [("Google/Chrome/User Data", "Default"), ("Microsoft/Edge/User Data", "Profile 1"), ("BraveSoftware/Brave-Browser/User Data", "Default"),
                      ("Chromium/User Data", "Default"), ("Vivaldi/User Data", "Default")]:
    p = winroot / browser / name
    p.mkdir(parents=True)
    (p / "Preferences").write_text(json.dumps({"extensions": {"settings": {up.EXT_ID: {"path": str(wa), "location": 4}}}}))
sp = winroot / "Microsoft/Edge/User Data/Default"
sp.mkdir(parents=True, exist_ok=True)
(sp / "Secure Preferences").write_text(json.dumps({"extensions": {"settings": {up.EXT_ID: {"path": str(wb), "location": 4}}}}))
paths = up.preference_paths(str(winroot), True)
ok("windows: Preferences and Secure Preferences of all five browsers are read", len(paths) == 6 and sum(p.endswith("Secure Preferences") for p in paths) == 1, paths)
macroot = Path(TMP) / "maclayout"
mp = macroot / "Google/Chrome/Default"
mp.mkdir(parents=True, exist_ok=True)
(mp / "Preferences").write_text("{}")
ok("windows: the mac layout isn't searched on Windows", up.preference_paths(str(macroot), True) == [])
ok("windows: two distinct folders are both found", sorted(up.find_folders(str(winroot), True)) == sorted([os.path.realpath(wa), os.path.realpath(wb)]), up.find_folders(str(winroot), True))
(sp / "Secure Preferences").unlink()
ok("windows: one folder across browsers is one folder", up.find_folders(str(winroot), True) == [os.path.realpath(wa)])
# saved folder is reused with no picker and no browser lookup, also on later updates
forget()
up.save_folder(str(wa))
r = up.handle(req(good, "2.0.0"), support=str(Path(TMP) / "nobrowsers"), chooser=lambda: (_ for _ in ()).throw(AssertionError("asked")))
ok("windows: the saved folder is reused without asking", r.get("ok") and (wa / "src/a.js").exists(), r)
# a locked folder: rename fails, so it's overwritten in place; a failure restores the old files
up.WINDOWS = True
try:
    lk = install_dir("locked")
    (lk / "gone.txt").write_text("x")
    real_rename = os.rename
    lk2 = Path(TMP) / "locked2"
    up.os.rename = lambda a, b, *x, **k: (_ for _ in ()).throw(PermissionError("in use")) if str(a) in (os.path.realpath(lk), os.path.realpath(lk2)) else real_rename(a, b)
    r = run(lk, good, "2.0.0")
    ok("windows: a locked folder is updated in place", r.get("ok") and (lk / "src/a.js").exists() and not (lk / "old.txt").exists() and not (lk / "gone.txt").exists(), r)
    ok("windows: in-place update leaves no backup or temp folder", not os.path.exists(str(lk) + ".passbridge-old") and not os.path.exists(str(lk) + ".passbridge-new"))
    install_dir("locked2")
    real_copy = shutil.copyfile
    n = []

    def copy_fail(a, b, *x, **k):
        n.append(1)
        if len(n) == 2:
            raise PermissionError("locked file")
        return real_copy(a, b, *x, **k)

    up.shutil.copyfile = copy_fail
    r = run(lk2, make_zip([("manifest.json", manifest("2.0.0")), ("a.js", "1"), ("b.js", "2")]), "2.0.0")
    up.shutil.copyfile = real_copy
    ok("windows: a failed in-place update restores the old files", not r["ok"] and (lk2 / "old.txt").exists() and json.load(open(lk2 / "manifest.json"))["version"] == "1.0.0" and not (lk2 / "a.js").exists(), r)
finally:
    up.os.rename = real_rename
    up.WINDOWS = False

# install-helper
def helper_zip(version="2.0.0", extra=(), root="passbridge-macos-helper"):
    entries = [(f"{root}/passbridge-policy.py", "# new policy"), (f"{root}/passbridge-updater.py", "# new updater")]
    if version is not None:
        entries.append((f"{root}/VERSION", version + "\n"))
    return make_zip(entries + list(extra))


def hreq(z, version):
    return {"op": "install-helper", "zip": base64.b64encode(z).decode(), "version": version}


app = Path(TMP) / "app"
app.mkdir(parents=True, exist_ok=True)
(app / "passbridge-policy.py").write_text("# old policy")
ok("status: helperVersion is null when unknown", up.handle({"op": "status"}, support=TMP).get("helperVersion", 1) is None)
ran = []
r = up.handle(hreq(helper_zip(), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: replaces the scripts", r.get("ok") and (app / "passbridge-policy.py").read_text() == "# new policy" and (app / "passbridge-updater.py").read_text() == "# new updater", r)
ok("install-helper: writes helper-version and status returns it", (app / "helper-version").read_text() == "2.0.0" and up.handle({"op": "status"}, support=TMP)["helperVersion"] == "2.0.0")
ok("install-helper: a new host script runs the installer, no leftover temp files", len(ran) == 1 and not list(app.glob("*.new")), ran)
ran.clear()
r = up.handle(hreq(helper_zip(), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: no new host means no installer run", r.get("ok") and not ran, (r, ran))
ok("install-helper: no new .py and no code-reader.zip -> no installer call", r.get("ok") and not ran, (r, ran))
import hashlib

reader_zip = ("passbridge-macos-helper/code-reader.zip", "fake app zip A")
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [reader_zip]), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: new code-reader.zip sha runs installer", r.get("ok") and len(ran) == 1, (r, ran))
(app / "code-reader.sha").write_text(hashlib.sha256(b"fake app zip A").hexdigest() + "\n")
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [reader_zip]), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: same sha does not", r.get("ok") and not ran, (r, ran))
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [("passbridge-macos-helper/code-reader.zip", "fake app zip B")]), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: a different code-reader.zip sha runs installer again", r.get("ok") and len(ran) == 1, (r, ran))
ps1 = ("passbridge-windows-helper/code-reader.ps1", "# reader script A")
cfg = ("passbridge-windows-helper/code-reader.json", '{"timeoutMs": 1000}')
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [ps1, cfg], "passbridge-windows-helper"), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: reader files not yet installed run the installer", r.get("ok") and len(ran) == 1, (r, ran))
(app / "code-reader.ps1").write_text("# reader script A")
(app / "code-reader.json").write_text('{"timeoutMs": 1000}')
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [ps1, cfg], "passbridge-windows-helper"), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: unchanged reader files do not run the installer and give no error", r.get("ok") and not ran, (r, ran))
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [("passbridge-windows-helper/code-reader.ps1", "# reader script B"), cfg], "passbridge-windows-helper"), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: a changed code-reader.ps1 runs the installer", r.get("ok") and len(ran) == 1, (r, ran))
ran.clear()
r = up.handle(hreq(helper_zip("2.0.0", [ps1, ("passbridge-windows-helper/code-reader.json", '{"timeoutMs": 2000}')], "passbridge-windows-helper"), "2.0.0"), installer=lambda root: ran.append(root))
ok("install-helper: a changed code-reader.json runs the installer", r.get("ok") and len(ran) == 1, (r, ran))
(app / "code-reader.ps1").unlink()
(app / "code-reader.json").unlink()
for label, z, v in [
    ("no VERSION file", helper_zip(None), "3.0.0"),
    ("path traversal", helper_zip("3.0.0", [("passbridge-macos-helper/../../evil.py", "x")]), "3.0.0"),
    ("absolute path", helper_zip("3.0.0", [("/tmp/pb-evil.py", "x")]), "3.0.0"),
    ("version mismatch", helper_zip("3.0.0"), "9.9.9"),
]:
    before = (app / "passbridge-policy.py").read_text()
    r = up.handle(hreq(z, v), installer=lambda root: None)
    ok(f"install-helper: {label} is refused and nothing changes", not r["ok"] and (app / "passbridge-policy.py").read_text() == before and (app / "helper-version").read_text() == "2.0.0" and not (Path(TMP) / "evil.py").exists(), r)
hl = zipfile.ZipInfo("passbridge-macos-helper/link.py")
hl.external_attr = 0o120777 << 16
r = up.handle(hreq(helper_zip("3.0.0", [hl]), "3.0.0"), installer=lambda root: None)
ok("install-helper: a symlink entry is refused", not r["ok"], r)

# framing over stdio
msg = json.dumps({"op": "status"}).encode()
p = subprocess.run([sys.executable, "-I", str(HOST)], input=struct.pack("<I", len(msg)) + msg, capture_output=True, timeout=30,
                   env={**os.environ, "PASSBRIDGE_APPDIR": os.path.join(TMP, "none")})
(n,) = struct.unpack("<I", p.stdout[:4])
ok("stdio: a status message gets one framed reply", json.loads(p.stdout[4 : 4 + n]).get("ok") is True, p.stdout[:80])

failed = results.count(False)
print(f"\n==== {len(results) - failed}/{len(results)} PASS ====")
sys.exit(1 if failed or not results else 0)
