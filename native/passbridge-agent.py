#!/usr/bin/python3
# agent sign-in host: Chrome starts it, it listens (a unix socket on macOS, a named pipe on Windows) and relays
# one JSON request to the extension (4-byte length-prefixed stdio) and the extension's reply back to that client.
# it adds nothing and sees no secret: the extension never sends one.
import getpass
import hmac
import json
import os
import re
import secrets
import socket
import struct
import subprocess
import sys
import threading
import time
import uuid

WINDOWS = os.name == "nt"
if WINDOWS:
    _default = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "PassBridge")
else:
    _default = "~/Library/Application Support/PassBridge"
APPDIR = os.path.expanduser(os.environ.get("PASSBRIDGE_APPDIR", _default))
_TEST_ENV = (
    bool(os.environ.get("PASSBRIDGE_APPDIR"))
    and os.path.realpath(APPDIR) != os.path.realpath(os.path.expanduser(_default))
)
SOCK = os.path.join(APPDIR, "agent.sock")
KEYFILE = os.path.join(APPDIR, "agent.key")
LOCKFILE = os.path.join(APPDIR, "agent.lock")
PIPE = r"\\.\pipe\passbridge-agent-" + getpass.getuser()
TIMEOUT = 90
MAX_MSG_BYTES = 16 * 1024 * 1024
# the code reader: a signed app that presses Allow on Apple's prompt and sends the code back over a one-shot socket
READER_APP = os.path.join(APPDIR, "PassBridge Code Reader.app")
# test-only overrides: ignored when running against the default production APPDIR
READER_CMD = os.environ.get("PASSBRIDGE_CODE_READER") if _TEST_ENV else None  # a JSON argv list, tests only
# Windows reads the code from the child's stdout pipe; tests set this to use that transport with PASSBRIDGE_CODE_READER on any OS
READER_STDOUT = bool(os.environ.get("PASSBRIDGE_READER_STDOUT")) if _TEST_ENV else False
READER_PS1 = os.path.join(APPDIR, "code-reader.ps1")
READER_JSON = os.path.join(APPDIR, "code-reader.json")
READER_CONNECT_S = 10
READER_TOTAL_S = float(os.environ.get("PASSBRIDGE_READER_TOTAL_S") or 70) if _TEST_ENV else 70.0  # the env var is for tests
# unlock: the pairing code iCloud for Windows shows, read from its window by a script that prints 6 digits and exits 0 (exit 1: no window yet)
PIN_PS1 = os.path.join(APPDIR, "read-pair-code.ps1")
PIN_CMD = os.environ.get("PASSBRIDGE_PIN_READER") if _TEST_ENV else None  # a JSON argv list, tests only
PIN_TOTAL_S = float(os.environ.get("PASSBRIDGE_PIN_TOTAL_S") or 20) if _TEST_ENV else 20.0  # the env var is for tests
CODE_RE = re.compile(r"^\d{6}$")
READER_ERRORS = ("no_prompt", "several_prompts", "reader_permission", "not_configured", "reader_failed")

out_lock = threading.Lock()
pending = {}  # id -> [event, reply]
pending_lock = threading.Lock()
lock_fd = None  # set once this process owns the endpoint
reader_lock = threading.Lock()
reads = {}  # rid -> state of a read in flight, so a cancel can reach it
reads_lock = threading.Lock()


def send_ext(obj):
    b = json.dumps(obj).encode()
    with out_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(b)) + b)
        sys.stdout.buffer.flush()


def read_ext():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (n,) = struct.unpack("<I", raw)
    if n == 0 or n > MAX_MSG_BYTES:
        return None
    data = sys.stdin.buffer.read(n)
    if len(data) < n:
        return None
    return json.loads(data)


def ask(req):
    rid = str(req.get("id", ""))
    if not rid or not isinstance(req.get("op"), str):
        return {"id": rid, "ok": False, "error": "bad_request"}
    # our own id on the wire, so two clients picking the same id can't get each other's reply
    wid = uuid.uuid4().hex
    ev = threading.Event()
    slot = [ev, None]
    with pending_lock:
        pending[wid] = slot
    try:
        send_ext({**req, "id": wid})
        if not ev.wait(TIMEOUT):
            return {"id": rid, "ok": False, "error": "timeout"}
        return {**slot[1], "id": rid}
    except Exception:
        return {"id": rid, "ok": False, "error": "extension_gone"}
    finally:
        with pending_lock:
            pending.pop(wid, None)


def handle(raw):
    try:
        req = json.loads(raw)
        if not isinstance(req, dict):
            raise ValueError
    except ValueError:
        return {"id": "", "ok": False, "error": "bad_request"}
    return ask(req)


def serve_client(conn):
    with conn, conn.makefile("rwb") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                f.write(json.dumps(handle(line)).encode() + b"\n")
                f.flush()
            except OSError:
                return


def serve_pipe_client(conn):
    # send_bytes/recv_bytes only: send()/recv() would unpickle what the client sends
    with conn:
        while True:
            try:
                raw = conn.recv_bytes()
            except (EOFError, OSError):
                return
            try:
                conn.send_bytes(json.dumps(handle(raw)).encode())
            except OSError:
                return


def load_key():
    # 32 random bytes made on first start; only this host and the CLI read the file
    os.makedirs(APPDIR, exist_ok=True)
    try:
        fd = os.open(KEYFILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        with open(KEYFILE, "rb") as f:
            return f.read()
    key = os.urandom(32)
    with os.fdopen(fd, "wb") as f:
        f.write(key)
    return key


def listen_pipe():
    from multiprocessing.connection import Listener

    srv = Listener(address=PIPE, family="AF_PIPE", authkey=load_key())
    while True:
        try:
            conn = srv.accept()
        except Exception:
            # a client without the key fails the handshake: drop it and keep listening
            continue
        threading.Thread(target=serve_pipe_client, args=(conn,), daemon=True).start()


def own_lock():
    # one relay per user owns the endpoint; the OS drops the lock when the process exits, so a crash leaves no stale owner
    global lock_fd
    os.makedirs(APPDIR, exist_ok=True)
    fd = os.open(LOCKFILE, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        if WINDOWS:
            import msvcrt

            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return False
    lock_fd = fd
    return True


def close_quietly(x):
    try:
        x.close()
    except Exception:
        pass


def unlink_quietly(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def kill_quietly(proc):
    try:
        if proc.poll() is None:
            proc.kill()
    except Exception:
        pass


def reply_result(reply, result):
    # one answer from the reader, whatever the transport: 6 digits or a known error name
    if result.get("ok") is True:
        code = str(result.get("code", "")).replace(" ", "")
        if not CODE_RE.match(code):
            return reply(ok=False, error="reader_failed")
        return reply(ok=True, code=code)
    err = result.get("error")
    return reply(ok=False, error=err if err in READER_ERRORS else "reader_failed")


def read_stdout(st):
    # run the reader with stdout piped (private to this process) and take its one JSON line. None when it failed
    if READER_CMD:
        cmd = list(json.loads(READER_CMD))
    else:
        cmd = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", READER_PS1]
    started = time.monotonic()
    proc = subprocess.Popen(
        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
    )
    st["proc"] = proc
    box = []
    got = threading.Event()

    def pump():
        try:
            box.append(proc.stdout.readline(65537))
        except Exception:
            box.append(b"")
        got.set()

    threading.Thread(target=pump, daemon=True).start()
    while not got.wait(0.2):
        if st["cancel"].is_set() or time.monotonic() - started > READER_TOTAL_S:
            kill_quietly(proc)
            return None
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        kill_quietly(proc)
        return None
    if proc.returncode != 0:
        return None
    try:
        obj = json.loads(box[0])
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def read_pin(st):
    # the pairing code for an unlock: run the script until it prints 6 digits or the time is up. the digits stay in this process
    if PIN_CMD:
        cmd = list(json.loads(PIN_CMD))
    elif WINDOWS:
        if not os.path.isfile(PIN_PS1):
            return {"ok": False, "error": "reader_missing"}
        cmd = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PIN_PS1]
    else:
        return {"ok": False, "error": "mac_only"}
    started = time.monotonic()
    while True:
        if st["cancel"].is_set() or time.monotonic() - started > PIN_TOTAL_S:
            return {"ok": False, "error": "no_prompt" if not st["cancel"].is_set() else "reader_failed"}
        proc = subprocess.Popen(
            cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
        st["proc"] = proc
        if st["cancel"].is_set():
            kill_quietly(proc)
        try:
            out, _ = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            kill_quietly(proc)
            return {"ok": False, "error": "reader_failed"}
        if st["cancel"].is_set():
            return {"ok": False, "error": "reader_failed"}
        if proc.returncode == 0:
            code = out.decode("ascii", "ignore").strip().replace(" ", "")
            if CODE_RE.match(code):
                return {"ok": True, "code": code}
            return {"ok": False, "error": "reader_failed"}
        if proc.returncode != 1:
            return {"ok": False, "error": "reader_failed"}
        time.sleep(1)


def read_code(rid, st, kind=None):
    # one read: launch the reader, take one answer over a one-shot socket, send it to the extension. the code lives only here
    def reply(**kw):
        send_ext({"event": "code", "rid": rid, **kw})

    # Windows reads the pairing code with a script; on Mac the code reader app does it in its read-only pin mode
    if kind == "pin" and (WINDOWS or PIN_CMD):
        if not reader_lock.acquire(timeout=2):
            return reply(ok=False, error="busy")
        try:
            r = read_pin(st)
        except Exception:
            r = {"ok": False, "error": "reader_failed"}
        finally:
            reader_lock.release()
            with reads_lock:
                reads.pop(rid, None)
        return reply(**r)

    path = None
    proc = None
    locked = False
    try:
        if not WINDOWS and sys.platform != "darwin" and not READER_CMD:
            return reply(ok=False, error="mac_only")
        if not reader_lock.acquire(timeout=2):
            return reply(ok=False, error="busy")
        locked = True
        if st["cancel"].is_set():
            return reply(ok=False, error="reader_failed")
        use_stdout = WINDOWS or (bool(READER_CMD) and READER_STDOUT)
        if not READER_CMD:
            if WINDOWS:
                if not (os.path.isfile(READER_PS1) and os.path.isfile(READER_JSON)):
                    return reply(ok=False, error="reader_missing")
            elif not os.path.isdir(READER_APP):
                return reply(ok=False, error="reader_missing")
        os.makedirs(APPDIR, exist_ok=True)
        if not WINDOWS:
            os.chmod(APPDIR, 0o700)
        if use_stdout:
            result = read_stdout(st)
            if result is None or st["cancel"].is_set():
                return reply(ok=False, error="reader_failed")
            return reply_result(reply, result)
        nonce = secrets.token_hex(16)
        path = os.path.join(APPDIR, "reader-%s.sock" % secrets.token_hex(8))
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        st["srv"] = srv
        srv.bind(path)
        os.chmod(path, 0o600)
        srv.listen(1)
        srv.settimeout(0.2)
        # the nonce goes in a 0600 file next to the socket, never in argv
        fd = os.open(path + ".nonce", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(nonce)
        mode = ["--pin"] if kind == "pin" else []
        if READER_CMD:
            cmd = list(json.loads(READER_CMD)) + ["--socket", path] + mode
        else:
            cmd = ["/usr/bin/open", "-g", "-j", "-n", "-a", READER_APP, "--args", "--socket", path] + mode
        started = time.monotonic()
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        conn = None
        while conn is None:
            if st["cancel"].is_set():
                return reply(ok=False, error="reader_failed")
            code = proc.poll()
            if code not in (None, 0):
                return reply(ok=False, error="reader_failed")
            if time.monotonic() - started > READER_CONNECT_S:
                return reply(ok=False, error="reader_failed")
            try:
                conn, _ = srv.accept()
            except (socket.timeout, BlockingIOError):
                continue
        st["conn"] = conn
        # one connection only: a second one is refused
        st["srv"] = None
        close_quietly(srv)
        conn.settimeout(0.2)
        buf = b""
        result = None
        while result is None:
            if st["cancel"].is_set() or time.monotonic() - started > READER_TOTAL_S:
                return reply(ok=False, error="reader_failed")
            if b"\n" not in buf:
                try:
                    chunk = conn.recv(4096)
                except socket.timeout:
                    continue
                if not chunk or len(buf) > 65536:
                    return reply(ok=False, error="reader_failed")
                buf += chunk
                continue
            line, buf = buf.split(b"\n", 1)
            try:
                obj = json.loads(line)
            except ValueError:
                return reply(ok=False, error="reader_failed")
            if not isinstance(obj, dict) or not hmac.compare_digest(str(obj.get("nonce", "")), nonce):
                return reply(ok=False, error="reader_failed")
            if "ok" in obj:
                result = obj
            elif obj.get("state") != "started":
                return reply(ok=False, error="reader_failed")
        if st["cancel"].is_set():
            return reply(ok=False, error="reader_failed")
        return reply_result(reply, result)
    except Exception:
        try:
            reply(ok=False, error="reader_failed")
        except Exception:
            pass
    finally:
        for k in ("conn", "srv"):
            if st.get(k):
                close_quietly(st[k])
                st[k] = None
        if path:
            unlink_quietly(path)
            unlink_quietly(path + ".nonce")
        if st.get("proc") is not None:
            kill_quietly(st["proc"])
        if proc is not None:
            try:
                proc.wait(timeout=1)
            except Exception:
                pass
        if locked:
            reader_lock.release()
        with reads_lock:
            reads.pop(rid, None)


def start_read(rid, kind=None):
    st = {"cancel": threading.Event(), "srv": None, "conn": None, "proc": None}
    with reads_lock:
        reads[rid] = st
    threading.Thread(target=read_code, args=(rid, st, kind), daemon=True).start()


def cancel_code(rid=None):
    # only the read with this rid (None: every read, when the extension is gone)
    with reads_lock:
        targets = [st for r, st in reads.items() if rid is None or r == rid]
    for st in targets:
        st["cancel"].set()
        for k in ("conn", "srv"):
            if st.get(k):
                close_quietly(st[k])
        if st.get("proc") is not None:
            kill_quietly(st["proc"])


def listen():
    standby = False
    while not own_lock():
        if not standby:
            standby = True
            send_ext({"event": "standby", "code": True, "pin": True})
        time.sleep(5)
    send_ext({"event": "active", "code": True, "pin": True})
    if WINDOWS:
        listen_pipe()
        return
    os.makedirs(APPDIR, exist_ok=True)
    os.chmod(APPDIR, 0o700)
    if os.path.exists(SOCK):
        os.unlink(SOCK)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK)
    os.chmod(SOCK, 0o600)
    srv.listen(8)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=serve_client, args=(conn,), daemon=True).start()


def gone():
    # stdin closed: answer everyone still waiting, then leave
    cancel_code()
    with pending_lock:
        for rid, slot in pending.items():
            slot[1] = {"id": rid, "ok": False, "error": "extension_gone"}
            slot[0].set()
    if lock_fd is not None:
        try:
            os.unlink(SOCK)
        except OSError:
            pass


def main():
    threading.Thread(target=listen, daemon=True).start()
    while True:
        try:
            msg = read_ext()
        except Exception:
            msg = None
        if msg is None:
            gone()
            # let the waiting handler threads write their replies
            threading.Event().wait(0.3)
            os._exit(0)
        if isinstance(msg, dict) and "cmd" in msg and "id" not in msg:
            rid = str(msg.get("rid", ""))
            if msg["cmd"] == "read_code":
                start_read(rid, "pin" if msg.get("kind") == "pin" else None)
            elif msg["cmd"] == "cancel_code":
                cancel_code(rid)
            continue
        rid = str(msg.get("id", "")) if isinstance(msg, dict) else ""
        with pending_lock:
            slot = pending.get(rid)
        if slot:
            slot[1] = msg
            slot[0].set()


if __name__ == "__main__":
    main()
