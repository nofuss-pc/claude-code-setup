import fnmatch, glob, json, os, re, shutil, sys, tempfile

HOME = os.path.expanduser("~")
CLAUDE = os.path.join(HOME, ".claude")
TARGET = os.path.join(HOME, ".gemini", "config", "plugins", "claude-skills")
SYNCED_PLUGINS = "plugins/synced/*/*"
SYNCED_SKILLS = "skills/synced/*"
FD_CACHE = "plugins/cache/claude-code-plugins/frontend-design/*"

NOTE_MARK = "<!-- claude-skills note -->"
NOTE_CONNECTORS = ("> **Antigravity note:** `~~category` placeholders (source control, project tracker, monitoring, chat, ...) "
                   "name tools Claude had connected through MCP. Antigravity has none of them unless `mcp_config.json` lists an "
                   "equivalent. Where a step says \"if ~~x is connected\", treat it as not connected: skip the "
                   "\"If Connectors Available\" section and ask the user for that information instead.")
NOTE_LONG = ("> **Antigravity note:** Antigravity loads only the first 24000 bytes of this file. Read the whole file at "
             "`{path}` before relying on the later sections.")
NOTE_DOCS = ("> **Antigravity note:** where this skill mentions Claude's own docs connector, docs skill or slide-deck artifact "
             "type, those do not exist in Antigravity. Produce the requested file directly with this skill's own steps.")

ENG = ["architecture", "code-review", "debug", "deploy-checklist", "documentation", "incident-response", "standup",
       "system-design", "tech-debt", "testing-strategy"]
SKILLS: dict = {n: (("plugin", SYNCED_PLUGINS, "engineering", f"skills/{n}"), None, NOTE_CONNECTORS) for n in ENG}
SKILLS.update({
    "frontend-design": (("glob", FD_CACHE + "/skills/frontend-design"), None, None),
    "humanizer": (("plugin", SYNCED_PLUGINS, "humanizer", "."), ["SKILL.md", "LICENSE"], None),
    "my-voice": (("glob", SYNCED_SKILLS + "/my-voice"), None, None),
    "docx": (("glob", SYNCED_SKILLS + "/docx"), None, NOTE_DOCS),
    "pdf": (("glob", SYNCED_SKILLS + "/pdf"), None, NOTE_DOCS),
    "pptx": (("glob", SYNCED_SKILLS + "/pptx"), None, NOTE_DOCS),
    "xlsx": (("glob", SYNCED_SKILLS + "/xlsx"), None, NOTE_DOCS),
})
ROOT_FILES = {"CONNECTORS.md": ("plugin", SYNCED_PLUGINS, "engineering", "CONNECTORS.md")}
SKIP_NAMES = {".git", "node_modules", "__pycache__", ".in_use", ".venv"}
SKIP_FILES = ("*.env", ".env.*", "*.key", "*.pem", "*.p12", "*.pfx", "*.db", "*.sqlite", "*.pyc")
SECRET = re.compile(r"(?i)(api[_-]?key|secret|token|passw(or)?d)\s*[:=]\s*['\"][A-Za-z0-9_\-/+=]{20,}['\"]")


def _newest(paths):
    return max(paths, key=os.path.getmtime) if paths else None


def resolve(where, base=CLAUDE):
    if where[0] == "glob":
        hits = [p for p in glob.glob(os.path.join(base, where[1])) if os.path.exists(p)]
        return _newest(hits)
    _, pat, pname, sub = where
    hits = []
    for root in glob.glob(os.path.join(base, pat)):
        try:
            with open(os.path.join(root, ".claude-plugin", "plugin.json"), encoding="utf-8") as f:
                ok = json.load(f).get("name") == pname
        except (OSError, ValueError):
            ok = False
        p = os.path.normpath(os.path.join(root, sub))
        if ok and os.path.exists(p):
            hits.append(p)
    return _newest(hits)


def add_note(text, note):
    m = re.match(r"(---\r?\n.*?\r?\n---\r?\n)", text, re.S)
    head, rest = (m.group(1), text[m.end():]) if m else ("", text)
    return f"{head}\n{NOTE_MARK}\n{note}\n{rest}"


def wanted_files(src, only):
    out = {}
    for root, dirs, names in os.walk(src):
        dirs[:] = [d for d in dirs if d not in SKIP_NAMES]
        for n in names:
            if any(fnmatch.fnmatch(n.lower(), p) for p in SKIP_FILES):
                continue
            rel = os.path.relpath(os.path.join(root, n), src).replace("\\", "/")
            if only is None or rel in only:
                out[rel] = os.path.join(root, n)
    return out


def build(base=CLAUDE):
    files, problems = {}, []
    for name, (where, only, note) in SKILLS.items():
        src = resolve(where, base)
        if not src or not os.path.isfile(os.path.join(src, "SKILL.md")):
            problems.append(f"{name}: source not found ({where[1] if where[0] == 'glob' else where[2]})")
            continue
        for rel, path in wanted_files(src, only).items():
            data = open(path, "rb").read()
            if rel.endswith((".md", ".py", ".txt", ".yaml", ".yml", ".json", ".js", ".sh")) and SECRET.search(data.decode("utf-8", "ignore")):
                problems.append(f"{name}/{rel}: looks like a secret, skill not copied")
                break
            if rel == "SKILL.md":
                text = data.decode("utf-8")
                notes = [note] if note else []
                if len(text.encode("utf-8")) > 23000:
                    notes.append(NOTE_LONG.format(path=os.path.join(TARGET, "skills", name, "SKILL.md")))
                if notes:
                    text = add_note(text, "\n".join(notes))
                data = text.encode("utf-8")
            files[f"skills/{name}/{rel}"] = data
        else:
            if "frontend-design" == name:
                lic = os.path.join(os.path.dirname(os.path.dirname(src)), "LICENSE")
                if os.path.isfile(lic) and f"skills/{name}/LICENSE" not in files:
                    files[f"skills/{name}/LICENSE"] = open(lic, "rb").read()
            continue
        files = {k: v for k, v in files.items() if not k.startswith(f"skills/{name}/")}
    for rel, where in ROOT_FILES.items():
        src = resolve(where, base)
        if src:
            files[rel] = open(src, "rb").read()
        else:
            problems.append(f"{rel}: source not found")
    files["plugin.json"] = (json.dumps({"name": "claude-skills", "version": "1.0.0", "description":
        "Claude's portable skills (engineering, frontend-design, humanizer, my-voice, docx/pdf/pptx/xlsx), copied from Claude "
        "by ~/.claude/agsync/skillsync.py; edit them in Claude, not here"}, indent=2) + "\n").encode()
    files["README.md"] = (b"Generated by ~/.claude/agsync/skillsync.py (python agsync.py skills). "
                          b"Do not edit here: the next sync overwrites it. To remove: delete this folder and its entry in "
                          b"~/.gemini/config/config.json.\nLicenses: each skill folder carries its own LICENSE where one exists "
                          b"(Apache-2.0 for frontend-design and docx/pdf/pptx/xlsx, MIT for humanizer and my-voice). The "
                          b"engineering skills ship without a license file; this copy is local, for personal use only.\n")
    return files, problems


def sync(dry=False, base=CLAUDE, target=TARGET):
    files, problems = build(base)
    have = {}
    if os.path.isdir(target):
        for root, _, names in os.walk(target):
            for n in names:
                p = os.path.join(root, n)
                have[os.path.relpath(p, target).replace("\\", "/")] = p
    added = [r for r in files if r not in have]
    changed = [r for r in files if r in have and open(have[r], "rb").read() != files[r]]
    removed = [r for r in have if r not in files]
    if dry:
        verb = "would "
    else:
        verb = ""
        for r in added + changed:
            d = os.path.join(target, r)
            os.makedirs(os.path.dirname(d), exist_ok=True)
            open(d, "wb").write(files[r])
        for r in removed:
            os.remove(os.path.join(target, r))
    n_sk = len({r.split("/")[1] for r in files if r.startswith("skills/")})
    print(f"[claude-skills] {verb}sync: {n_sk} skills, {len(files)} files -> {target}")
    for tag, lst in (("add", added), ("update", changed), ("remove", removed)):
        for r in lst:
            print(f"  {verb}{tag} {r}")
    if not (added or changed or removed):
        print("  no changes")
    for p in problems:
        print(f"  PROBLEM: {p}")
    return {"added": added, "changed": changed, "removed": removed, "problems": problems}


def selftest():
    tmp = tempfile.mkdtemp()
    base, tgt = os.path.join(tmp, "claude"), os.path.join(tmp, "agy", "claude-skills")

    def put(rel, text):
        p = os.path.join(base, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w", encoding="utf-8").write(text)
    eng = "plugins/synced/g1/g2"
    put(f"{eng}/.claude-plugin/plugin.json", '{"name": "engineering"}')
    put(f"{eng}/CONNECTORS.md", "connectors")
    for n in ENG:
        put(f"{eng}/skills/{n}/SKILL.md", f"---\nname: {n}\ndescription: d\n---\n# {n}\n")
    put("plugins/synced/g1/h/.claude-plugin/plugin.json", '{"name": "humanizer"}')
    put("plugins/synced/g1/h/SKILL.md", "---\nname: humanizer\n---\nbody\n")
    put("plugins/synced/g1/h/LICENSE", "MIT")
    put("plugins/synced/g1/h/README.md", "must not be copied")
    put("plugins/cache/claude-code-plugins/frontend-design/1.0/skills/frontend-design/SKILL.md", "---\nname: frontend-design\n---\nx\n")
    put("plugins/cache/claude-code-plugins/frontend-design/1.0/LICENSE", "Apache")
    for n in ("my-voice", "docx", "pdf", "pptx", "xlsx"):
        put(f"skills/synced/guid/{n}/SKILL.md", f"---\nname: {n}\n---\nbody\n")
    put("skills/synced/guid/docx/scripts/.env", "KEY=1")
    put("skills/synced/guid/pdf/leak.md", 'api_key = "abcdefghijklmnopqrstuvwxyz123456"\n')
    put("plugins/synced/other/o/.claude-plugin/plugin.json", '{"name": "full-auto"}')

    dry = sync(True, base, tgt)
    assert not os.path.exists(tgt) and "skills/debug/SKILL.md" in dry["added"]
    assert any(p.startswith("pdf/leak.md") for p in dry["problems"]), dry["problems"]
    r = sync(False, base, tgt)
    out = lambda rel: open(os.path.join(tgt, rel), encoding="utf-8").read()
    assert NOTE_MARK in out("skills/debug/SKILL.md") and out("skills/debug/SKILL.md").startswith("---\nname: debug")
    assert os.path.exists(os.path.join(tgt, "CONNECTORS.md")) and not os.path.exists(os.path.join(tgt, "skills/humanizer/README.md"))
    assert os.path.exists(os.path.join(tgt, "skills/humanizer/LICENSE")) and os.path.exists(os.path.join(tgt, "skills/frontend-design/LICENSE"))
    assert not os.path.exists(os.path.join(tgt, "skills/docx/scripts/.env")) and not os.path.exists(os.path.join(tgt, "skills/pdf"))
    assert not any("full-auto" in k for k in build(base)[0])
    assert sync(False, base, tgt)["added"] == [] and sync(True, base, tgt)["changed"] == []
    put("skills/synced/guid/docx/SKILL.md", "---\nname: docx\n---\nnew body\n")
    os.makedirs(os.path.join(tgt, "skills/stale"))
    open(os.path.join(tgt, "skills/stale/SKILL.md"), "w").write("old")
    r = sync(False, base, tgt)
    assert r["changed"] == ["skills/docx/SKILL.md"] and r["removed"] == ["skills/stale/SKILL.md"], r
    shutil.rmtree(tmp, ignore_errors=True)
    print("skillsync selftest OK")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "sync"
    if cmd == "selftest":
        selftest()
    elif cmd == "sync":
        sync("--dry-run" in sys.argv)
    else:
        sys.exit("usage: skillsync.py sync [--dry-run] | selftest")
