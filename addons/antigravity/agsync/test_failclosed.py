# Fail-closed check: without agsync.config.json, or with no usable mirrorRoot or project list, every command but the
# self-tests refuses and does nothing. Runs on a copy in a temp folder with a temp home folder; nothing it names is
# under your real home, so even a regression could only write inside the temp folder.
import json, os, shutil, string, subprocess, sys, tempfile

BASE = tempfile.mkdtemp(prefix="agsync-fc-")
HOME = os.path.join(BASE, "home")
PROJECT = os.path.join(BASE, "project")
MIRRORS = os.path.join(BASE, "mirrors")
for d in (HOME, PROJECT):
    os.makedirs(d)
# a drive root that does not exist here, so a regression cannot write to a real drive
NO_DRIVE = next((f"{c}:\\" for c in reversed(string.ascii_uppercase) if not os.path.exists(f"{c}:\\")), None) if os.name == "nt" else "/"
ENV = {**os.environ, "USERPROFILE": HOME, "HOME": HOME}

CASES = [
    ("missing file", None, "is missing or empty"),
    ("empty object", "{}", "is missing or empty"),
    ("no mirrorRoot", json.dumps({"projects": {"a": PROJECT}}), "must set mirrorRoot and projects"),
    ("empty mirrorRoot", json.dumps({"mirrorRoot": "", "projects": {"a": PROJECT}}), "must set mirrorRoot and projects"),
    ("no projects", json.dumps({"mirrorRoot": MIRRORS}), "must set mirrorRoot and projects"),
    ("drive root", json.dumps({"mirrorRoot": NO_DRIVE, "projects": {"a": PROJECT}}), "must be a folder for the mirrors"),
    ("home folder", json.dumps({"mirrorRoot": HOME, "projects": {"a": PROJECT}}), "must be a folder for the mirrors"),
]

for name, cfg, why in CASES:
    d = tempfile.mkdtemp(prefix="tool-", dir=BASE)
    for f in ("agsync.py", "skillsync.py"):
        shutil.copy(os.path.join(os.path.dirname(os.path.abspath(__file__)), f), d)
    if cfg is not None:
        with open(os.path.join(d, "agsync.config.json"), "w", encoding="utf-8") as fh:
            fh.write(cfg)
    for args in (["status"], ["push", "a"], ["push", "--reviewed", "a"], ["diff", "a"], ["adopt"]):
        r = subprocess.run([sys.executable, os.path.join(d, "agsync.py"), *args], capture_output=True, text=True, timeout=120, env=ENV)
        text = r.stdout + r.stderr
        assert r.returncode != 0 and why in text and "fails closed" in text, (name, args, r.returncode, text[-400:])
print("agsync fail-closed test OK")
