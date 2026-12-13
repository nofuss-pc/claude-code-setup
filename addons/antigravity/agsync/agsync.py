import contextlib, filecmp, fnmatch, hashlib, io, os, re, shutil, stat, subprocess, sys, tempfile

_CFG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agsync.config.json")
try:
    with open(_CFG_FILE, encoding="utf-8") as _f:
        _CFG = __import__("json").load(_f)
except FileNotFoundError:
    _CFG = {}
MIRROR_ROOT = os.path.normpath(_CFG.get("mirrorRoot") or os.path.join(os.path.expanduser("~"), "antigravity-work"))


def _config_refusal():
    root = str(_CFG.get("mirrorRoot") or "").strip()
    if not _CFG:
        return f"{_CFG_FILE} is missing or empty (copy agsync.config.example.json)"
    if not root or not _CFG.get("projects"):
        return f"{_CFG_FILE} must set mirrorRoot and projects"
    r = os.path.normcase(os.path.abspath(root)).rstrip("\\/")
    if not os.path.isabs(root) or r == os.path.normcase(os.path.expanduser("~")).rstrip("\\/") or os.path.splitdrive(r)[1] in ("", os.sep):
        return f"mirrorRoot must be a folder for the mirrors, not {root}"
    return ""


PROJECTS = {k: os.path.normpath(v) for k, v in _CFG.get("projects", {}).items()}
SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build"}
SKIP_FILES = ("*.env", ".env.*", "*.key", "*.pem", "*.p12", "*.jks", "*.pfx",
              "*.db", "*.sqlite", "*.csv", "*.xlsx", "*.reg",
              "*.apk", "*.keystore", "*.btsnoop", "*.pcap", "*.pcapng", "*.cfa", "bugreport*")
TOP_SKIP = {os.path.normpath(k): set(v) for k, v in _CFG.get("topSkip", {}).items()}
PROJECT_SKIP = {os.path.normpath(k): (tuple(v[0]), tuple(v[1])) for k, v in _CFG.get("projectSkip", {}).items()}
REVIEW_FLAG = {k: tuple(v) for k, v in _CFG.get("reviewFlag", {}).items()}
INSTRUCTION_NAMES = {"claude.md", "claude.local.md", "agents.md", "gemini.md", ".gitattributes", ".gitignore",
                     ".mcp.json"}
INSTRUCTION_DIRS = {".vscode", ".github", ".claude", ".gemini", ".agents", "_agents", ".agent", "_agent"}
SCAN_WAIVER_NAMES = {".gitleaks.toml", ".gitleaksignore"}


def _key(path):
    return os.path.normcase(os.path.normpath(path))


def _lookup(table, src, default):
    return next((v for k, v in table.items() if _key(k) == _key(src)), default)


def project_skipped(src, rel):
    dirs_globs, file_globs = _lookup(PROJECT_SKIP, src, ((), ()))
    parts = rel.lower().split("/")
    return (any(fnmatch.fnmatch(p, g) for p in parts[:-1] for g in dirs_globs)
            or any(fnmatch.fnmatch(parts[-1], g) for g in file_globs))


TAG = "claude-sync"
SKIP_PATHSPEC = ["--", "."] + [f":(exclude,glob)**/{d}/**" for d in sorted(SKIP_DIRS - {".git"})]
REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


class Refused(Exception):
    pass


def _reparse(st):
    return bool(getattr(st, "st_file_attributes", 0) & REPARSE) or stat.S_ISLNK(st.st_mode)


def _same_real(path):
    return os.path.normcase(os.path.realpath(path)) == os.path.normcase(os.path.abspath(path))


def mirror_problems(mirror):
    bad = []
    try:
        if _reparse(os.lstat(mirror)) or not _same_real(mirror):
            return ["the mirror folder or a folder above it is a link or reparse point"]
    except OSError as x:
        return [f"cannot read the mirror folder: {x.strerror}"]
    gd = os.path.join(mirror, ".git")
    if os.path.lexists(gd) or not external(mirror):
        if not os.path.lexists(gd) or _reparse(os.lstat(gd)) or not stat.S_ISDIR(os.lstat(gd).st_mode):
            bad.append(".git is not a plain folder")
    for rel in ("objects/info/alternates", "objects/info/http-alternates", "commondir"):
        if os.path.lexists(os.path.join(gd, rel)):
            bad.append(f".git/{rel} exists")
    stack = [(mirror, False)]
    while stack and len(bad) < 20:
        d, in_git = stack.pop()
        try:
            entries = list(os.scandir(d))
        except OSError as e:
            bad.append(f"cannot list {os.path.relpath(d, mirror)}: {e.strerror}")
            continue
        for e in entries:
            rel = os.path.relpath(e.path, mirror)
            try:
                listed, st = e.stat(follow_symlinks=False), os.lstat(e.path)
            except OSError as x:
                bad.append(f"cannot read {rel}: {x.strerror}")
                continue
            top_git = d == mirror and e.name.lower() == ".git"
            if _reparse(listed) or _reparse(st):
                bad.append(f"link or reparse point: {rel}")
            elif e.name.lower() == ".git" and not top_git and not in_git:
                bad.append(f"nested .git (git would read another repo there): {rel}")
            elif stat.S_ISDIR(st.st_mode):
                if in_git or top_git or e.name not in SKIP_DIRS:
                    stack.append((e.path, in_git or top_git))
            elif st.st_nlink > 1:
                bad.append(f"hard-linked file: {rel}")
    return bad


def check_mirror(mirror):
    if bad := mirror_problems(mirror):
        raise Refused("; ".join(bad))


def mirror_path(mirror, rel):
    d = os.path.normpath(os.path.join(mirror, rel))
    if not d.lower().startswith(os.path.normpath(mirror).lower() + os.sep):
        raise Refused(f"path leaves the mirror: {rel}")
    p = os.path.normpath(mirror)
    for part in os.path.relpath(d, p).split(os.sep):
        p = os.path.join(p, part)
        if os.path.lexists(p) and _reparse(os.lstat(p)):
            raise Refused(f"link or reparse point: {os.path.relpath(p, mirror)}")
    return d


def check_real_parent(mirror, d):
    real, root = os.path.normcase(os.path.realpath(os.path.dirname(d))), os.path.normcase(os.path.realpath(mirror))
    if real != root and not real.startswith(root + os.sep):
        raise Refused(f"folder resolves outside the mirror: {os.path.relpath(d, mirror)}")


STATE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state")


def _state_file(repo):
    path = os.path.normcase(os.path.abspath(repo))
    return os.path.join(STATE_DIR, f"{os.path.basename(path)}-{hashlib.sha1(path.encode()).hexdigest()[:12]}.sync")


GITDIRS = os.path.join(os.path.expanduser("~"), ".agsync", "gitdirs")
ADOPTED = "agsync-adopted"


def _ext_gitdir(repo):
    return os.path.join(GITDIRS, os.path.basename(_state_file(repo))[:-len(".sync")] + ".git")


def _is_mirror(repo):
    k = _key(repo)
    return k.startswith(_key(MIRROR_ROOT) + os.sep) or os.path.exists(_state_file(repo))


def external(repo):
    return os.path.isfile(os.path.join(_ext_gitdir(repo), ADOPTED))


def _gitdir(repo):
    ext = _ext_gitdir(repo)
    if os.path.isdir(ext):
        return ext
    if _is_mirror(repo):
        raise Refused(f"agsync's git folder for this mirror is missing ({ext}); check the mirror by hand, then "
                      f"`agsync adopt <name>`")
    return os.path.join(repo, ".git")


def _rmtree(path):
    shutil.rmtree(path, onexc=lambda f, p, e: (os.chmod(p, stat.S_IWRITE), f(p)))


def recorded(repo):
    try:
        with open(_state_file(repo)) as f:
            return f.read().strip()
    except FileNotFoundError:
        return ""


def record(repo):
    os.makedirs(STATE_DIR, exist_ok=True)
    sha = git(repo, "rev-parse", f"refs/tags/{TAG}").strip()
    with open(_state_file(repo), "w") as f:
        f.write(sha)


def base(mirror):
    rec = recorded(mirror)
    if not git(mirror, "rev-parse", "-q", "--verify", f"{rec or 'refs/tags/' + TAG}^{{commit}}", check=False).strip():
        raise Refused(f"the last claude-sync commit {rec[:12]} is gone from the mirror (history rewritten?): review "
                      f"the mirror by hand, then delete {_state_file(mirror)} and push" if rec else
                      f"tag {TAG} is missing and no sync commit is recorded: review the mirror by hand, then push")
    return rec or TAG


def skipped(rel):
    if ".expo" in rel.lower().split("/"):
        return True
    if os.path.basename(rel).lower() == ".env.example":
        return False
    return any(fnmatch.fnmatch(os.path.basename(rel).lower(), p) for p in SKIP_FILES)


GIT_EXEC_KEY = re.compile(r"^(filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command)|merge\..+\.driver"
                          r"|core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)"
                          r"|credential\..*helper|.+\.(command|cmd|program))$", re.I)
EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
NO_HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "no-hooks")


def _run(repo, args, env=None, raw=False, work_tree=None, index=None):
    base = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    base.update(GIT_DIR=_gitdir(repo), GIT_WORK_TREE=work_tree or repo)
    if index:
        base["GIT_INDEX_FILE"] = index
    text = {} if raw else {"text": True, "encoding": "utf-8", "errors": "replace"}
    return subprocess.run(["git", "--no-optional-locks", "-C", repo, *args], capture_output=True,
                          env={**base, **(env or {})}, **text)


def git(repo, *args, check=True, raw=False, work_tree=None, index=None):
    os.makedirs(NO_HOOKS, exist_ok=True)
    over = {"core.fsmonitor": "false", "core.hooksPath": NO_HOOKS, "core.sshCommand": "", "core.pager": "cat",
            "core.editor": "", "core.askPass": "", "diff.external": "", "credential.helper": "",
            "gpg.program": "", "core.untrackedCache": "false",
            "gc.auto": "0", "maintenance.auto": "false", "core.bare": "false", "core.quotePath": "false",
            "core.longpaths": "true"}
    fixed = {k.lower() for k in over}
    for e in _run(repo, ["config", "--list", "--includes", "-z"], work_tree=work_tree).stdout.split("\0"):
        k = e.split("\n")[0]
        if GIT_EXEC_KEY.match(k) and k.lower() not in fixed:
            fixed.add(k.lower())
            over[k] = ""
            if k.lower().startswith("filter."):
                over[k.rsplit(".", 1)[0] + ".required"] = "false"
    env = {"GIT_CONFIG_COUNT": str(len(over))}
    for i, (k, v) in enumerate(over.items()):
        env[f"GIT_CONFIG_KEY_{i}"], env[f"GIT_CONFIG_VALUE_{i}"] = k, v
    tag = _run(repo, ["rev-parse", "-q", "--verify", f"{recorded(repo) or 'refs/tags/' + TAG}^{{tree}}"], env,
               work_tree=work_tree).stdout.strip()
    r = _run(repo, [f"--attr-source={tag or EMPTY_TREE}", *args], env, raw, work_tree, index)
    if check and r.returncode:
        sys.exit(f"git {' '.join(args)} failed in {repo}:\n{r.stderr}")
    return r.stdout


def source_files(src):
    top = _lookup(TOP_SKIP, src, ())
    if os.path.isdir(os.path.join(src, ".git")):
        out = git(src, "ls-files", "-z", "-co", "--exclude-standard")
        low = {t.lower() for t in top}
        files = [f for f in out.split("\0") if f and f.split("/")[0].lower() not in low]
    else:
        files = []
        for root, dirs, names in os.walk(src):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not (root == src and d in top)]
            files += [os.path.relpath(os.path.join(root, n), src).replace("\\", "/") for n in names]
    return {f for f in files if not skipped(f) and not project_skipped(src, f) and os.path.isfile(os.path.join(src, f))}


def ag_changes(mirror):
    check_mirror(mirror)
    since = base(mirror)
    git(mirror, "add", "-A", *SKIP_PATHSPEC)
    if bad := mirror_problems(mirror):
        git(mirror, "read-tree", since)
        raise Refused("changed while being read: " + "; ".join(bad))
    raw = git(mirror, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames",
              "--name-status", "-z", since, *SKIP_PATHSPEC)
    f = raw.split("\0")
    return "\n".join(f"{s}\t{p}" for s, p in zip(f[0::2], f[1::2]) if s)


def review_warnings(mirror, changes, src=None, name=None, tree=None):
    out = []
    paths = [line.split("\t", 1)[1] for line in changes.splitlines() if "\t" in line]
    flag = REVIEW_FLAG.get(name or "", ())
    flagged = [p for p in paths if p.lower().startswith(flag)] if flag else []
    if flagged:
        out.append("WARNING: review-flagged change (write layer, guard, device code, plugins or dependencies): "
                   + ", ".join(flagged) + ". Needs an independent review before it reaches Claude's folder.")
    instr = [p for p in paths if os.path.basename(p).lower() in INSTRUCTION_NAMES
             or {c.lower() for c in p.split("/")[:-1]} & INSTRUCTION_DIRS]
    if instr:
        out.append("WARNING: instruction or config files changed (agents load these, .gitignore/.gitattributes can hide "
                   "files from this list): " + ", ".join(instr) + ". Review them first.")
    waivers = [p for p in paths if os.path.basename(p).lower() in SCAN_WAIVER_NAMES]
    rng = [base(mirror), tree] if tree else ["--cached", base(mirror)]
    hunk, cur = False, ""
    for line in git(mirror, "diff", "-U0", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
                    "--ignore-submodules=all", *rng, *SKIP_PATHSPEC, raw=True).decode("utf-8", "replace").split("\n"):
        if line.startswith("diff "):
            hunk = False
        elif not hunk and line.startswith("+++ "):
            cur = line[6:] if line.startswith("+++ b/") else line[4:]
        elif line.startswith("@@"):
            hunk = True
        elif hunk and line.startswith("+") and "gitleaks:" "allow" in line and f"{cur} (gitleaks:" "allow)" not in waivers:
            waivers.append(f"{cur} (gitleaks:" "allow)")
    if waivers:
        out.append("WARNING: secret-scan waivers changed (.gitleaks.toml, .gitleaksignore or an added gitleaks:" "allow "
                   "line can switch Claude's pre-push scan off): " + ", ".join(waivers) + ". Read each one; keep it "
                   "only if it waives a real false positive.")
    ignored = [f for f in git(mirror, "ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory",
                               *SKIP_PATHSPEC).split("\0") if f and not (src and os.path.exists(os.path.join(src, f)))]
    if ignored:
        out.append(f"NOTE: {len(ignored)} ignored path(s) in the mirror, not in this list and not reviewed: "
                   + ", ".join(ignored[:5]) + (" ..." if len(ignored) > 5 else ""))
    return out


def tag_warnings(mirror):
    rec, tag = recorded(mirror), git(mirror, "rev-parse", "-q", "--verify", f"refs/tags/{TAG}", check=False).strip()
    if rec and tag != rec:
        return [f"WARNING: tag {TAG} was moved or removed in the mirror (recorded {rec[:12]}, now "
                f"{tag[:12] or 'none'}); changes are measured from the recorded commit."]
    if not rec:
        return [f"NOTE: no recorded sync commit yet, so this is measured from the tag, which Antigravity can move; "
                f"the next push records it."]
    return []


def _init_git(mirror):
    os.makedirs(_ext_gitdir(mirror))
    git(mirror, "init", "-q")
    for k, v in (("user.name", "agsync"), ("user.email", "agsync@localhost"), ("core.autocrlf", "false")):
        git(mirror, "config", k, v)
    with open(os.path.join(_gitdir(mirror), "info", "exclude"), "a") as f:
        f.write("\n".join(f"{d}/" for d in SKIP_DIRS - {".git"}) + "\n" + "\n".join(SKIP_FILES) + "\n!.env.example\n")


def _mark_adopted(mirror):
    open(os.path.join(_ext_gitdir(mirror), ADOPTED), "w").write("agsync adopt\n")


def init_mirror(mirror):
    os.makedirs(mirror)
    _init_git(mirror)
    _mark_adopted(mirror)


def adopt(name, mirror):
    if external(mirror):
        return print(f"[{name}] already has its own git folder: {_ext_gitdir(mirror)}")
    if os.path.isdir(_ext_gitdir(mirror)):
        _rmtree(_ext_gitdir(mirror))
    check_mirror(mirror)
    rec = recorded(mirror)
    if not rec:
        raise Refused("no recorded sync commit: run a push first")
    src_git = os.path.join(mirror, ".git")
    try:
        _init_git(mirror)
        check_mirror(mirror)
        git(mirror, "-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "fetch", "-q", "--no-tags",
            "--no-write-fetch-head", src_git, "+refs/*:refs/ag-import/*")
        if not git(mirror, "rev-parse", "-q", "--verify", f"{rec}^{{commit}}", check=False).strip():
            raise Refused(f"recorded sync {rec[:12]} not found in the mirror's .git")
        for ref in git(mirror, "for-each-ref", "--format=%(refname)", "refs/ag-import/").split():
            git(mirror, "update-ref", "-d", ref)
        git(mirror, "update-ref", "refs/heads/master", rec)
        git(mirror, "symbolic-ref", "HEAD", "refs/heads/master")
        git(mirror, "tag", "-f", TAG, rec)
        git(mirror, "read-tree", rec)
        record(mirror)
        _mark_adopted(mirror)
    except BaseException:
        if os.path.isdir(_ext_gitdir(mirror)):
            _rmtree(_ext_gitdir(mirror))
        raise
    print(f"[{name}] adopted: git folder {_ext_gitdir(mirror)}, sync {rec[:12]}; the mirror's .git is now Antigravity's")


def lock_pipe(mirror):
    real = re.sub(r"[A-Z]+", lambda m: m.group().lower(), os.path.realpath(mirror))
    return r"\\.\pipe\ai-bridge-write-" + hashlib.sha256(real.encode("utf-8")).hexdigest()


@contextlib.contextmanager
def mirror_lock(mirror):
    from multiprocessing.connection import Listener
    try:
        lock = Listener(lock_pipe(mirror), family="AF_PIPE")
    except OSError:
        raise Refused("an agy-bridge edit job is running in this mirror, or another agsync run (it holds the mirror's "
                      "write lock); wait for it to end, then rerun")
    try:
        yield
    finally:
        lock.close()


def push(name, src, mirror, reviewed):
    try:
        with mirror_lock(mirror):
            _push(name, src, mirror, reviewed)
    except Refused as e:
        print(f"[{name}] REFUSED, mirror left as it is (remove the cause by hand, then rerun): {e}")


def _push(name, src, mirror, reviewed):
    if not os.path.isdir(src):
        return print(f"[{name}] source missing: {src}")
    if not os.path.lexists(mirror):
        init_mirror(mirror)
    elif changes := ag_changes(mirror):
        if not reviewed:
            return print(f"[{name}] NOT synced: Antigravity changes await review:\n{changes}")
        git(mirror, "commit", "-q", "--allow-empty", "-m", "antigravity changes (reviewed by Claude)")
    check_mirror(mirror)
    wanted, vanished = source_files(src), 0
    for rel in sorted(wanted):
        s, d = os.path.join(src, rel), mirror_path(mirror, rel)
        try:
            if not os.path.exists(d) or not filecmp.cmp(s, d, shallow=False):
                os.makedirs(os.path.dirname(d), exist_ok=True)
                check_real_parent(mirror, d)
                if os.path.lexists(d):
                    os.remove(d)
                shutil.copy2(s, d)
        except FileNotFoundError:
            if os.path.lexists(s):
                raise
            print(f"[{name}] skipped (vanished during push): {rel}")
            vanished += 1
    tracked = [f for f in git(mirror, "ls-files", "-z").split("\0") if f]
    for rel in {f for f in set(tracked) - wanted if not skipped(f)}:
        d = mirror_path(mirror, rel)
        if os.path.lexists(d):
            os.remove(d)
    check_mirror(mirror)
    git(mirror, "add", "-A", *SKIP_PATHSPEC)
    if git(mirror, "status", "--porcelain", "--ignore-submodules=all", *SKIP_PATHSPEC).strip():
        git(mirror, "commit", "-q", "-m", "claude sync")
    git(mirror, "tag", "-f", TAG)
    git(mirror, "add", "--renormalize", "-A", *SKIP_PATHSPEC)
    if git(mirror, "status", "--porcelain", "--ignore-submodules=all", *SKIP_PATHSPEC).strip():
        git(mirror, "commit", "-q", "-m", "claude sync (renormalize)")
        git(mirror, "tag", "-f", TAG)
    record(mirror)
    print(f"[{name}] synced ({len(wanted)} files" + (f", {vanished} skipped as vanished" if vanished else "") + f") -> {mirror}")


def tamper_checks():
    found, reason, changed = planted_hooks() + planted_outside(), guard_problem(), snapshot_problem()
    if found or reason or changed:
        tamper_response(found, reason=reason, snapshot=changed and changed[0])


def status_all(names, checks):
    checks()
    failed = []
    for n in names:
        try:
            status(n, os.path.join(MIRROR_ROOT, n), PROJECTS[n])
        except SystemExit as e:
            lines = [x.strip() for x in str(e.code or "git failed").splitlines() if x.strip()]
            print(f"[{n}] ERROR, not read: {' / '.join(lines[:2])}")
            failed.append(n)
    return failed


def lock_held(mirror):
    try:
        return lock_pipe(mirror)[len("\\\\.\\pipe\\"):].lower() in {n.lower() for n in os.listdir("\\\\.\\pipe\\")}
    except OSError:
        return False


def status(name, mirror, src=None):
    if not os.path.lexists(mirror):
        return print(f"[{name}] no mirror yet")
    if lock_held(mirror):
        return print(f"[{name}] a bridge edit job (or another agsync run) is working in this mirror; not read now")
    try:
        changes = ag_changes(mirror)
        warn = tag_warnings(mirror) + review_warnings(mirror, changes, src, name)
    except Refused as e:
        return print(f"[{name}] REFUSED, nothing read (remove the cause by hand, then rerun): {e}")
    print(f"[{name}] {mirror}\n{changes}" if changes else f"[{name}] no Antigravity changes")
    for line in warn:
        print(f"  {line}")


AGY_CONFIG = os.path.join(os.path.expanduser("~"), ".gemini", "config", "config.json")
AGY_AUTO = "CASCADE_COMMANDS_AUTO_EXECUTION_AUTO"
AGENT_DIRS = (".agents", "_agents", ".agent", "_agent")
WATCHER_HEARTBEAT = os.path.join(STATE_DIR, "watcher-heartbeat")
OUTSIDE_BASES = (os.path.expanduser("~"), *_CFG.get("outsideBases", []))
GUARD_HOOKS = os.path.join(os.path.expanduser("~"), ".gemini", "config", "plugins", "claude-carryover", "hooks.json")
GUARD_TEMPLATE = _CFG.get("guardTemplate") or os.path.join(os.path.expanduser("~"), ".claude", "addons", "antigravity", "agy-guard", "install", "hooks.json")
AGY_PLUGINS = os.path.join(os.path.expanduser("~"), ".gemini", "config", "plugins")
AGY_SNAPSHOT = os.path.join(STATE_DIR, "agy-snapshot.json")
SNAPSHOT_IGNORE = {"userSettings.customThemeSeedsDark", "userSettings.orchestratorModel",
                   "userSettings.orchestratorExecutorModel"}
AGY_POLICY = "config:userSettings.autoExecutionPolicy"


_AGENT_UP = {a.upper() for a in AGENT_DIRS}


def _agent_name(name):
    return name.rstrip(". ").upper() in _AGENT_UP


def is_planted(path):
    parts = re.split(r"[\\/]+", path)
    return parts[-1].rstrip(". ").upper() == "HOOKS.JSON" and any(_agent_name(p) for p in parts[:-1])


def planted_hooks(root=None, depth=1):
    root = root or MIRROR_ROOT
    found = {}
    pre = "" if root.startswith("\\\\") else "\\\\?\\"

    def add(p):
        found.setdefault(os.path.normcase(p[len(pre):]), p[len(pre):])
    stack = [(pre + os.path.abspath(root) if pre else root, 0)]
    while stack:
        d, level = stack.pop()
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for e in entries:
            if _agent_name(e.name) and os.path.lexists(p := os.path.join(e.path, "hooks.json")):
                add(p)
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISDIR(st.st_mode) and not _reparse(st):
                if depth is None or level < depth:
                    stack.append((e.path, level + 1))
            elif _reparse(st):
                for a in AGENT_DIRS:
                    if os.path.lexists(p := os.path.join(e.path, a, "hooks.json")):
                        add(p)
            if depth is None and not stat.S_ISDIR(st.st_mode) and is_planted(e.path):
                add(e.path)
    return sorted(found.values())


def planted_outside(bases=None):
    found = set()
    for b in bases or OUTSIDE_BASES:
        try:
            entries = list(os.scandir("\\\\?\\" + os.path.abspath(b)))
        except OSError:
            continue
        for e in entries:
            if not _agent_name(e.name):
                continue
            try:
                linked = _reparse(e.stat(follow_symlinks=False))
            except OSError:
                linked = True
            if linked:
                if os.path.lexists(p := os.path.join(e.path, "hooks.json")):
                    found.add(p)
            else:
                found.update(planted_hooks(e.path, None))
    return sorted(found)


def guard_problem(config=AGY_CONFIG, hooks=GUARD_HOOKS, template=GUARD_TEMPLATE):
    import json
    try:
        with open(config, encoding="utf-8") as f:
            if json.load(f)["plugins"]["claude-carryover"]["enabled"] is not True:
                return "the guard plugin is not enabled"
        with open(hooks, encoding="utf-8") as f:
            live = json.load(f)
        with open(template, encoding="utf-8") as f:
            want = json.load(f)
    except (OSError, ValueError, KeyError, TypeError) as e:
        return f"cannot read it ({type(e).__name__})"
    if not (isinstance(live, dict) and len(live) == 1 and next(iter(live)).startswith("agy-")
            and list(live.values()) == list(want.values())):
        return "the guard's hooks.json is not the installed one"
    return None


def _digest(obj):
    import json
    return hashlib.sha256(json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
                          .encode("utf-8", "surrogatepass")).hexdigest()


def _file_digest(path, mask_key=False):
    import json
    try:
        with open(path, "rb") as f:
            data = f.read()
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unreadable"
    if not mask_key:
        return hashlib.sha256(data).hexdigest()
    try:
        obj = json.loads(data.decode("utf-8-sig"))
    except ValueError:
        return "unparseable"
    if isinstance(obj, dict):
        obj = sorted(([("agy-<key>" if str(k).startswith("agy-") else k), v] for k, v in obj.items()), key=_digest)
    return _digest(obj)


PLUGIN_DOCS = re.compile(r"(?i).*\.md$|license.*")
PLUGIN_SKIP = {"claude-skills": {"skills"}, "claude-carryover": {"rules"}}


def _plugin_parts(name, path, parts):
    pre = f"plugin:{name}/"
    stack = [path]
    while stack:
        d = stack.pop()
        try:
            inner = list(os.scandir(d))
        except OSError:
            parts[pre + ("" if d == path else os.path.relpath(d, path).replace("\\", "/") + "/")] = "unreadable"
            continue
        for x in inner:
            rel = os.path.relpath(x.path, path).replace("\\", "/")
            try:
                xs = x.stat(follow_symlinks=False)
            except OSError:
                parts[pre + rel] = "unreadable"
                continue
            if _reparse(xs):
                parts[pre + rel] = "link"
            elif stat.S_ISDIR(xs.st_mode):
                if x.name.lower() != ".in_use" and not (d == path and x.name.lower() in PLUGIN_SKIP.get(name, ())):
                    stack.append(x.path)
            elif not PLUGIN_DOCS.fullmatch(x.name):
                parts[pre + rel] = _file_digest(x.path, name == "claude-carryover" and d == path
                                                and x.name.lower().startswith("hooks.json"))
    for fn in ("hooks.json", "plugin.json"):
        parts.setdefault(pre + fn, "missing")


def agy_state(config=None, plugins=None):
    import json
    parts = {}
    try:
        with open(config or AGY_CONFIG, encoding="utf-8-sig") as f:
            cfg = json.load(f)
        if not isinstance(cfg, dict):
            raise ValueError
    except (OSError, ValueError):
        cfg, parts["config"] = {}, "unreadable"
    for k, v in cfg.items():
        if k == "userSettings" and isinstance(v, dict):
            parts.update({f"config:userSettings.{u}": _digest(x) for u, x in v.items()
                          if f"userSettings.{u}" not in SNAPSHOT_IGNORE})
        else:
            parts[f"config:{k}"] = _digest(v)
    try:
        entries = list(os.scandir(plugins or AGY_PLUGINS))
    except OSError:
        entries, parts["plugins"] = [], "unreadable"
    for e in entries:
        try:
            st = e.stat(follow_symlinks=False)
        except OSError:
            parts[f"plugin:{e.name}"] = "unreadable"
            continue
        if _reparse(st):
            parts[f"plugin:{e.name}"] = "link"
        elif not stat.S_ISDIR(st.st_mode):
            parts[f"plugin:{e.name}"] = _file_digest(e.path)
        else:
            parts[f"plugin:{e.name}"] = "folder"
            _plugin_parts(e.name, e.path, parts)
    return parts


def snapshot_problem(config=None, plugins=None, snap=None):
    import json
    try:
        with open(snap or AGY_SNAPSHOT, encoding="utf-8") as f:
            approved = json.load(f)["parts"]
        if not isinstance(approved, dict):
            raise TypeError
    except (OSError, ValueError, KeyError, TypeError):
        return "no approved snapshot (agsync snapshot --approve, after a look)", "no-snapshot"
    cur = agy_state(config, plugins)
    if cur.get(AGY_POLICY) == _digest(AGY_AUTO):
        if AGY_POLICY in approved:
            cur[AGY_POLICY] = approved[AGY_POLICY]
        else:
            del cur[AGY_POLICY]
    diff = sorted(k for k in cur.keys() | approved.keys() if cur.get(k) != approved.get(k))
    if not diff:
        return None
    names = [re.sub(r"[^\w.\-:/ ]", "?", k)[:60] for k in diff[:8]]
    more = f" and {len(diff) - 8} more" if len(diff) > 8 else ""
    return f"changed since the approved snapshot: {', '.join(names)}{more}", _digest({k: cur.get(k) for k in diff})


def app_install():
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\121a0be4-63bd-531e-acf8-fc3924c7e984") as k:
            return winreg.QueryValueEx(k, "InstallLocation")[0]
    except OSError:
        return None


def snapshot_cli(args):
    import json, time
    approve, config, plugins, snap = False, AGY_CONFIG, AGY_PLUGINS, AGY_SNAPSHOT
    ghooks, gtemplate = GUARD_HOOKS, GUARD_TEMPLATE
    it = iter(args)
    for a in it:
        if a == "--approve":
            approve = True
        elif a in ("--config", "--plugins", "--snapshot", "--guard-hooks", "--guard-template"):
            v = next(it)
            if a == "--config":
                config = v
            elif a == "--plugins":
                plugins = v
            elif a == "--snapshot":
                snap = v
            elif a == "--guard-hooks":
                ghooks = v
            else:
                gtemplate = v
        else:
            sys.exit(f"unknown argument {a!r}; usage: agsync.py snapshot [--approve] [--config f] [--plugins d] [--snapshot f]")
    p = snapshot_problem(config, plugins, snap)
    print(p[0] if p else "Antigravity's config and plugins match the approved snapshot")
    if not approve:
        return 1 if p else 0
    if reason := guard_problem(config, ghooks, gtemplate):
        print(f"REFUSED: not approved, {reason}")
        return 2
    parts = agy_state(config, plugins)
    if odd := sorted(k for k, v in parts.items() if v in ("unreadable", "unparseable", "link")):
        print(f"REFUSED: not approved, cannot vouch for: {', '.join(re.sub(r'[^\w.\-:/ ]', '?', k)[:60] for k in odd[:8])}")
        return 2
    data = {"approved": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "app_install": app_install(),
            "parts": parts}
    tmp = snap + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1, sort_keys=True)
    os.replace(tmp, snap)
    print(f"approved: {len(data['parts'])} parts recorded in {snap} (app installed at {data['app_install']})")
    return 0


def tamper_cli(args):
    notify, scan, outside, config, paths, bases = True, False, False, AGY_CONFIG, [], []
    ghooks, gtemplate, plugins, snap, known = GUARD_HOOKS, GUARD_TEMPLATE, AGY_PLUGINS, AGY_SNAPSHOT, set()
    it = iter(args)
    for a in it:
        if a == "--known":
            known.update(x for x in next(it).split(",") if x)
        elif a == "--plugins":
            plugins = next(it)
        elif a == "--snapshot":
            snap = next(it)
        elif a == "--no-notify":
            notify = False
        elif a == "--scan":
            scan = True
        elif a == "--outside":
            outside = True
        elif a == "--base":
            bases.append(next(it))
        elif a == "--guard-hooks":
            ghooks = next(it)
        elif a == "--guard-template":
            gtemplate = next(it)
        elif a == "--config":
            config = next(it)
        elif a == "--stdin":
            paths += [line.lstrip("﻿").rstrip("\r\n") for line in sys.stdin if line.strip("﻿ \r\n")]
        else:
            paths.append(a)
    found = list(dict.fromkeys(([p for d in paths or [MIRROR_ROOT] for p in planted_hooks(d, None)] if scan
                                else [p for p in paths if is_planted(p)]) + (planted_outside(bases) if outside else [])))
    reason = guard_problem(config, ghooks, gtemplate) if outside else None
    changed = snapshot_problem(config, plugins, snap) if outside else None
    if not found and not reason and not changed:
        return 0
    ids = [hashlib.sha1(os.path.normcase(p).encode("utf-8", "surrogatepass")).hexdigest()[:16]
           for p in found + (["guard: " + reason] if reason else []) + (["snapshot: " + changed[1]] if changed else [])]
    tamper_response(found, config=config, notify=notify and not set(ids) <= known, reason=reason,
                    snapshot=changed and changed[0])
    for i in ids:
        print("FOUND " + i)
    return 3


def watcher_note(now=None):
    import time
    try:
        age = (now or time.time()) - os.path.getmtime(WATCHER_HEARTBEAT)
    except OSError:
        age = None
    if age is not None and age <= 600:
        return None
    since = "no heartbeat" if age is None else f"silent for {int(age // 60)} min"
    return (f"NOTE: the Antigravity hook watcher is not running ({since}; logon task agy-hook-watcher): "
            "keep Antigravity at AUTO, never 'run every command'.")


def tamper_response(found, config=AGY_CONFIG, notify=True, reason=None, snapshot=None):
    import json
    def rel(p):
        try:
            return os.path.relpath(p, MIRROR_ROOT)
        except ValueError:
            return p
    names = sorted({re.sub(r"[^\w.\- ]", "?", rel(p))[:80] for p in found})
    if found:
        print(f"ALERT: Antigravity guard tamper risk: {len(found)} hooks.json in an agent folder "
              f"(paths, as data: {names}). It can switch Antigravity's guard off. Tell the user now; "
              "remove the file only after the user has seen it.")
    if reason:
        print(f"ALERT: Antigravity guard registration changed: {reason} ({GUARD_HOOKS}, plugin claude-carryover in "
              f"{config}). Antigravity may run unguarded. Tell the user now; restore it only after they have seen it.")
    if snapshot:
        print(f"ALERT: Antigravity's permission, hook or plugin settings differ from the approved snapshot: {snapshot}. "
              "Tell the user now; after a look, `agsync.py snapshot --approve` renews the snapshot.")
    auto = False
    try:
        with open(config, encoding="utf-8") as f:
            cfg = json.load(f)
        us = cfg.get("userSettings") if isinstance(cfg, dict) else None
        if not isinstance(us, dict):
            raise ValueError("no userSettings object")
        if us.get("autoExecutionPolicy") != AGY_AUTO:
            shutil.copy2(config, config + ".bak-tamper")
            us["autoExecutionPolicy"] = AGY_AUTO
            tmp = config + ".tmp-tamper"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(cfg, f, indent=2, ensure_ascii=False)
            os.replace(tmp, config)
            print(f"  Antigravity's autoExecutionPolicy set back to AUTO in {config} (backup .bak-tamper); "
                  "the app reads it at its next start.")
        auto = True
    except Exception as e:
        print(f"  could not set Antigravity back to AUTO ({type(e).__name__}): the user does it in Antigravity's settings")
    if notify:
        what = ("Its setting is back to AUTO from its next start." if auto else
                "It could NOT be set back to AUTO: set AUTO in its settings.")
        head = " and ".join((["a hooks.json in an agent folder"] if found else []) +
                            (["its guard registration changed"] if reason else []) +
                            (["its permission, hook or plugin settings changed"] if snapshot else []))
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(["msg", "*", "/TIME:0", f"Antigravity guard tamper risk: {head}. {what} "
                            "Close Antigravity now and tell Claude before using it."],
                           timeout=10, capture_output=True)


PATCH_PROTECTED = {".git", ".claude", ".agents", "_agents", ".agent", "_agent", ".gemini", ".mcp.json"}


def _snapshot(mirror):
    ag_changes(mirror)
    since, tree = base(mirror), git(mirror, "write-tree").strip()
    raw = git(mirror, "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames",
              "--name-status", "-z", since, tree, *SKIP_PATHSPEC)
    f = raw.split("\0")
    return "\n".join(f"{s}\t{p}" for s, p in zip(f[0::2], f[1::2]) if s), since, tree


def _diff_args(since, tree, paths):
    return ["--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all", since, tree,
            "--", *(paths or ["."]), *SKIP_PATHSPEC[2:]]


def diff(name, mirror, paths=()):
    try:
        with mirror_lock(mirror):
            changes, since, tree = _snapshot(mirror)
            text = git(mirror, "diff", *_diff_args(since, tree, list(paths)))
            warn = tag_warnings(mirror) + review_warnings(mirror, changes, PROJECTS.get(name), name, tree)
    except Refused as e:
        return print(f"[{name}] REFUSED, nothing read (remove the cause by hand, then rerun): {e}")
    print(text or f"[{name}] no Antigravity changes")
    for line in warn:
        print(line)


def patch(name, mirror, out):
    target = os.path.normcase(os.path.realpath(out))
    for root in {os.path.normcase(os.path.realpath(p)) for p in (mirror, MIRROR_ROOT)}:
        if target == root or target.startswith(root + os.sep):
            return print(f"[{name}] REFUSED: the patch file must be outside every mirror (Antigravity could edit it)")
    try:
        with mirror_lock(mirror):
            changes, since, tree = _snapshot(mirror)
            raw = git(mirror, "diff", "--raw", "-z", "--no-renames", *_diff_args(since, tree, []))
            fields, left = raw.split("\0"), []
            for meta, path in zip(fields[0::2], fields[1::2]):
                mode = meta.split()[1] if meta.startswith(":") else ""
                parts = {re.sub(r"[. ]+$", "", re.sub(r":.*$", "", p)).lower() for p in path.split("/")}
                if mode in ("120000", "160000") or parts & PATCH_PROTECTED:
                    left.append(path)
            if any("�" in p for p in left):
                raise Refused("a link or protected path has a non-UTF-8 name; handle the mirror by hand")
            excl = [f":(exclude,literal){p}" for p in left]
            data = git(mirror, "diff", "--binary", *_diff_args(since, tree, []), *excl, raw=True)
            warn = tag_warnings(mirror) + review_warnings(mirror, changes, PROJECTS.get(name), name, tree)
    except Refused as e:
        return print(f"[{name}] REFUSED, nothing read (remove the cause by hand, then rerun): {e}")
    with open(out, "wb") as f:
        f.write(data)
    print(f"[{name}] patch written: {out} ({len(data)} bytes). Read it before `git apply --binary` in Claude's folder.")
    for p in left:
        print(f"  LEFT OUT (link, submodule or protected path; copy by hand after reading): {p}")
    for line in warn:
        print(f"  {line}")


def selftest():
    global MIRROR_ROOT, STATE_DIR, GITDIRS
    tmp = tempfile.mkdtemp()
    real_state, STATE_DIR = STATE_DIR, os.path.join(tmp, "state")
    real_dirs, GITDIRS = GITDIRS, os.path.join(tmp, "gitdirs")
    for k in (*TOP_SKIP, *PROJECT_SKIP):
        assert any(_key(k) == _key(v) for v in PROJECTS.values()), f"skip table key {k} is not a PROJECTS source"
    src, MIRROR_ROOT = os.path.join(tmp, "src"), os.path.join(tmp, "mirrors")
    m = os.path.join(MIRROR_ROOT, "p")
    os.makedirs(os.path.join(src, "node_modules"))
    for rel, text in (("a.txt", "a"), ("gone.txt", "g"), (".env", "secret"), ("node_modules/x.js", "x"),
                      (".env.local", "s"), ("Data.DB", "d"), ("t.csv", "c"), ("c.pfx", "p"), (".env.example", "K=")):
        open(os.path.join(src, rel), "w").write(text)
    os.makedirs(os.path.join(src, "projects")); open(os.path.join(src, "projects", "p.txt"), "w").write("p")
    TOP_SKIP[src] = {"projects"}
    push("p", src, m, False)
    assert sorted(os.listdir(m)) == [".env.example", "a.txt", "gone.txt"], os.listdir(m)
    assert external(m) and recorded(m)
    assert ".env.example" in git(m, "ls-files")
    open(os.path.join(m, "a.txt"), "w").write("ag edit")
    open(os.path.join(m, "new.txt"), "w").write("ag new")
    assert "a.txt" in ag_changes(m) and "new.txt" in ag_changes(m)
    push("p", src, m, False)
    assert open(os.path.join(m, "a.txt")).read() == "ag edit"
    os.remove(os.path.join(src, "gone.txt"))
    push("p", src, m, True)
    assert open(os.path.join(m, "a.txt")).read() == "a" and not os.path.exists(os.path.join(m, "gone.txt"))
    assert "ag new" in git(m, "show", "HEAD~1:new.txt")
    assert ag_changes(m) == ""
    from multiprocessing.connection import Listener
    open(os.path.join(m, "a.txt"), "w").write("ag edit 2")
    xp = os.path.join(tmp, "x.patch")
    holder = Listener(lock_pipe(m), family="AF_PIPE")
    try:
        for f in (lambda: push("p", src, m, True), lambda: diff("p", m), lambda: patch("p", m, xp)):
            with contextlib.redirect_stdout(io.StringIO()) as out:
                f()
            assert "REFUSED" in out.getvalue() and "agy-bridge edit job is running" in out.getvalue(), out.getvalue()
        assert open(os.path.join(m, "a.txt")).read() == "ag edit 2" and not os.path.exists(xp)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            status("p", m, src)
        assert "not read now" in out.getvalue() and "a.txt" not in out.getvalue(), out.getvalue()
    finally:
        holder.close()
    with contextlib.redirect_stdout(io.StringIO()) as out:
        status("p", m, src)
    assert "a.txt" in out.getvalue() and not lock_held(m), out.getvalue()
    assert lock_pipe(m) == "\\\\.\\pipe\\ai-bridge-write-" + hashlib.sha256(os.path.realpath(m).lower().encode("utf-8")).hexdigest()
    assert os.path.realpath(m) != os.path.realpath(m).lower(), "the test path has no capitals: the case check proves nothing"
    deep = os.path.join(m, *(["d" * 50] * 5), "long.txt")
    assert len(deep) > 260
    os.makedirs("\\\\?\\" + os.path.dirname(deep))
    with open("\\\\?\\" + deep, "w") as f:
        f.write("long")
    assert "long.txt" in ag_changes(m), "a path over 260 characters is not listed"
    shutil.rmtree("\\\\?\\" + os.path.join(m, "d" * 50))
    src_q = os.path.join(tmp, "src_q")
    os.makedirs(src_q)
    open(os.path.join(src_q, "q.txt"), "w").write("q")
    real_projects = dict(PROJECTS)
    PROJECTS.clear()
    PROJECTS.update({"zq9": src_q, "p": src})
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            push("zq9", src_q, os.path.join(MIRROR_ROOT, "zq9"), False)
        real_ag = ag_changes
        globals()["ag_changes"] = lambda mm: (sys.exit(f"git status failed in {mm}:\nfatal: Filename too long")
                                              if os.path.basename(mm) == "zq9" else real_ag(mm))
        order = []
        try:
            with contextlib.redirect_stdout(io.StringIO()) as out:
                failed = status_all(["zq9", "p"], lambda: order.append(sys.stdout.getvalue()))
        finally:
            globals()["ag_changes"] = real_ag
        text = out.getvalue()
        assert order == [""] and failed == ["zq9"], (order, failed, text)
        assert "[zq9] ERROR, not read: git status failed in" in text and "fatal: Filename too long" in text and "[p] " in text, text
    finally:
        PROJECTS.clear()
        PROJECTS.update(real_projects)
    with mirror_lock(m):
        try:
            Listener(lock_pipe(m), family="AF_PIPE").close()
            raise AssertionError("a second listener got the mirror's lock while agsync held it")
        except OSError:
            pass
    Listener(lock_pipe(m), family="AF_PIPE").close()
    assert lock_pipe(m) != lock_pipe(src) and lock_pipe(m) == lock_pipe(m.upper())
    push("p", src, m, True)
    assert ag_changes(m) == ""
    real_sf = source_files
    globals()["source_files"] = lambda s: real_sf(s) | {"ghost/gone.txt"}
    log = io.StringIO()
    try:
        with contextlib.redirect_stdout(log):
            push("p", src, m, True)
    finally:
        globals()["source_files"] = real_sf
    assert "skipped (vanished during push): ghost/gone.txt" in log.getvalue() and "1 skipped" in log.getvalue(), log.getvalue()
    outside = os.path.join(tmp, "outside"); os.makedirs(outside); open(os.path.join(outside, "o.js"), "w").write("o")
    os.makedirs(os.path.join(m, "node_modules", "real")); open(os.path.join(m, "node_modules", "real", "r.js"), "w").write("r")
    import _winapi
    _winapi.CreateJunction(outside, os.path.join(m, "node_modules", "lnk"))
    open(os.path.join(_gitdir(m), "info", "exclude"), "w").write("")
    assert mirror_problems(m) == [] and ag_changes(m) == "", ag_changes(m)
    assert "node_modules" not in git(m, "ls-files")
    os.rmdir(os.path.join(m, "node_modules", "lnk"))
    shutil.rmtree(os.path.join(m, "node_modules")); _winapi.CreateJunction(outside, os.path.join(m, "node_modules"))
    assert any("node_modules" in p for p in mirror_problems(m)), mirror_problems(m)
    os.rmdir(os.path.join(m, "node_modules"))
    open(os.path.join(m, ".gitignore"), "w").write("hidden.txt\n"); open(os.path.join(m, "hidden.txt"), "w").write("h")
    w = review_warnings(m, ag_changes(m))
    assert any(".gitignore" in x for x in w) and any("hidden.txt" in x for x in w), w
    REVIEW_FLAG["p"] = ("lay/",)
    os.makedirs(os.path.join(m, "Lay")); open(os.path.join(m, "Lay", "Wé.kt"), "w").write("w")
    w = review_warnings(m, ag_changes(m), name="p")
    assert any("review-flagged" in x and "Lay/Wé.kt" in x for x in w), w
    del REVIEW_FLAG["p"]
    open(os.path.join(m, "CLAUDE.md"), "w").write("loosened")
    assert any("instruction" in x and "CLAUDE.md" in x for x in review_warnings(m, ag_changes(m))), "no instr warning"
    assert not any("secret-scan" in x for x in review_warnings(m, ag_changes(m))), "waiver warning without a waiver"
    open(os.path.join(m, ".gitleaksignore"), "w").write("abc:n.txt:github-pat:1\n")
    open(os.path.join(m, ".GITLEAKS.toml"), "w").write("[allowlist]\n")
    open(os.path.join(m, "n.txt"), "w").write("k = 1 # gitleaks:" "allow\n")
    open(os.path.join(m, "r.txt"), "wb").write(b"k = 1\r# gitleaks:" b"allow\n")
    w = [x for x in review_warnings(m, ag_changes(m)) if "secret-scan" in x]
    assert w and all(s in w[0] for s in (".gitleaksignore", ".GITLEAKS.toml", "n.txt (gitleaks:" "allow)",
                                         "r.txt (gitleaks:" "allow)")), w
    _, since, tree = _snapshot(m)
    assert any("n.txt (gitleaks:" "allow)" in x for x in review_warnings(m, ag_changes(m), tree=tree))
    os.makedirs(os.path.join(m, ".claude")); open(os.path.join(m, ".claude", "settings.json"), "w").write("{}")
    open(os.path.join(m, "latin.txt"), "wb").write(b"caf\xe9\n")
    out = os.path.join(tmp, "p.patch")
    log = io.StringIO()
    with contextlib.redirect_stdout(log):
        patch("p", m, out)
        patch("p", m, os.path.join(m, "in.patch"))
        os.makedirs(os.path.join(MIRROR_ROOT, "q"))
        patch("p", m, os.path.join(MIRROR_ROOT, "q", "other.patch"))
    assert "LEFT OUT" in log.getvalue() and ".claude/settings.json" in log.getvalue(), log.getvalue()
    assert log.getvalue().count("REFUSED: the patch file must be outside") == 2, log.getvalue()
    assert any("instruction" in x for x in log.getvalue().splitlines())
    body = open(out, "rb").read()
    assert b"Lay/W\xc3\xa9.kt" in body and b".claude" not in body and b"caf\xe9" in body, body
    app = os.path.join(tmp, "apply"); shutil.copytree(src, app, ignore=shutil.ignore_patterns("node_modules", "projects"))
    subprocess.run(["git", "-C", app, "init", "-q"], capture_output=True)
    r = subprocess.run(["git", "-C", app, "apply", "--binary", out], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert open(os.path.join(app, "latin.txt"), "rb").read().replace(b"\r\n", b"\n") == b"caf\xe9\n"
    gsrc = os.path.join(tmp, "gsrc")
    for rel in ("k.txt", "Notes/Decompiled/v.kt", "jadx-out/a.kt", "btsnoop_hci.log", "lib/x.JAVA", "src/ok.kt"):
        os.makedirs(os.path.dirname(os.path.join(gsrc, rel)), exist_ok=True); open(os.path.join(gsrc, rel), "w").write("v")
    subprocess.run(["git", "-C", gsrc, "init", "-q"], capture_output=True)
    PROJECT_SKIP[gsrc.upper() + "\\"] = (("decomp*", "jadx*"), ("*.log", "*.java"))
    assert source_files(gsrc) == {"k.txt", "src/ok.kt"}, source_files(gsrc)
    del PROJECT_SKIP[gsrc.upper() + "\\"]
    esrc = os.path.join(tmp, "esrc")
    expo = (".expo/devices.json", "apps/mobile/.Expo/settings.json", "lib/.expo")
    for rel in (*expo, "keep.expo.ts"):
        os.makedirs(os.path.dirname(os.path.join(esrc, rel)), exist_ok=True); open(os.path.join(esrc, rel), "w").write("v")
    subprocess.run(["git", "-C", esrc, "init", "-q"], capture_output=True)
    listed = git(esrc, "ls-files", "-co", "--exclude-standard").splitlines()
    assert set(expo) <= set(listed), listed
    assert source_files(esrc) == {"keep.expo.ts"}, source_files(esrc)
    with contextlib.redirect_stdout(io.StringIO()):
        push("e", esrc, os.path.join(MIRROR_ROOT, "e"), False)
    assert sorted(os.listdir(os.path.join(MIRROR_ROOT, "e"))) == ["keep.expo.ts"], os.listdir(os.path.join(MIRROR_ROOT, "e"))
    m2, src2 = os.path.join(MIRROR_ROOT, "legacy"), os.path.join(tmp, "src2")
    os.makedirs(m2); os.makedirs(src2); open(os.path.join(src2, "c.txt"), "w").write("c")
    open(os.path.join(m2, "c.txt"), "w").write("c")
    sh = lambda *a: subprocess.run(["git", "-C", m2, "-c", "user.name=t", "-c", "user.email=t@t", *a],
                                   capture_output=True, text=True).stdout.strip()
    sh("init", "-q"); sh("add", "-A"); sh("commit", "-qm", "old-style sync"); sh("tag", TAG)
    os.makedirs(STATE_DIR, exist_ok=True)
    open(_state_file(m2), "w").write(sh("rev-parse", "HEAD"))
    rec2 = recorded(m2)
    assert not external(m2)
    st = io.StringIO()
    with contextlib.redirect_stdout(st):
        status("legacy", m2)
    assert "git folder for this mirror is missing" in st.getvalue(), st.getvalue()
    sh("commit", "-q", "--allow-empty", "-m", "x"); open(_state_file(m2), "w").write("0" * 40)
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            adopt("legacy", m2)
        except Refused:
            pass
    assert not os.path.isdir(_ext_gitdir(m2))
    open(_state_file(m2), "w").write(rec2)
    with contextlib.redirect_stdout(io.StringIO()):
        adopt("legacy", m2)
    assert external(m2) and recorded(m2) == rec2 and ag_changes(m2) == ""
    assert git(m2, "for-each-ref", "--format=%(refname)").split() == ["refs/heads/master", f"refs/tags/{TAG}"]
    sh("tag", "-f", TAG, "HEAD~1")
    open(os.path.join(m2, ".git", "config"), "a").write("[core]\n\tfsmonitor = calc.exe\n\tworktree = C:/\n")
    open(os.path.join(m2, ".git", "HEAD"), "w").write("garbage\n")
    assert ag_changes(m2) == ""
    _rmtree(os.path.join(m2, ".git"))
    open(os.path.join(m2, "c.txt"), "w").write("ag")
    assert "c.txt" in ag_changes(m2) and recorded(m2) == rec2
    os.rename(_ext_gitdir(m2), _ext_gitdir(m2) + ".away")
    sh("init", "-q")
    with contextlib.redirect_stdout(io.StringIO()) as st:
        status("legacy", m2)
    assert "git folder for this mirror is missing" in st.getvalue(), st.getvalue()
    os.rename(_ext_gitdir(m2) + ".away", _ext_gitdir(m2))
    shutil.rmtree(tmp, ignore_errors=True)
    STATE_DIR = real_state
    GITDIRS = real_dirs
    import json
    pr = os.path.join(tmp, "planted")
    os.makedirs(os.path.join(pr, "m", "_agent"))
    assert planted_hooks(pr) == []
    open(os.path.join(pr, "m", "_agent", "hooks.json"), "w").close()
    assert planted_hooks(pr) == [os.path.join(pr, "m", "_agent", "hooks.json")]
    cfgp = os.path.join(tmp, "agy-config.json")
    with open(cfgp, "w") as f:
        json.dump({"userSettings": {"autoExecutionPolicy": "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER", "x": [1]}}, f)
    with contextlib.redirect_stdout(io.StringIO()):
        tamper_response(planted_hooks(pr), config=cfgp, notify=False)
    with open(cfgp) as f:
        assert json.load(f) == {"userSettings": {"autoExecutionPolicy": AGY_AUTO, "x": [1]}}
    assert os.path.exists(cfgp + ".bak-tamper")
    for odd in ('[]', '{"userSettings": []}', 'not json'):
        with open(cfgp, "w") as f:
            f.write(odd)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            tamper_response(planted_hooks(pr), config=cfgp, notify=False)
        assert "could not set" in out.getvalue(), odd
    deep = os.path.join(pr, "a", "b", ".AGENTS.")
    os.makedirs("\\\\?\\" + deep)
    open("\\\\?\\" + os.path.join(deep, "hooks.json"), "w").close()
    os.makedirs(os.path.join(pr, "a", "_agent", "sub"))
    open(os.path.join(pr, "a", "_agent", "sub", "Hooks.JSON"), "w").close()
    os.makedirs(os.path.join(pr, "plugins", "x", "hooks"))
    open(os.path.join(pr, "plugins", "x", "hooks", "hooks.json"), "w").close()
    outside = os.path.join(tmp, "outside")
    os.makedirs(os.path.join(outside, "inner", ".agents"))
    open(os.path.join(outside, "hooks.json"), "w").close()
    open(os.path.join(outside, "inner", ".agents", "hooks.json"), "w").close()
    import _winapi
    _winapi.CreateJunction(outside, os.path.join(pr, "a", ".agent"))
    _winapi.CreateJunction(os.path.join(outside, "inner"), os.path.join(pr, "lnk"))
    os.makedirs(os.path.join(outside, "inner", "deeper", ".agents"))
    open(os.path.join(outside, "inner", "deeper", ".agents", "hooks.json"), "w").close()
    shallow = planted_hooks(pr)
    assert shallow == [os.path.join(pr, *p) for p in (("a", ".agent", "hooks.json"), ("lnk", ".agents", "hooks.json"),
                                                      ("m", "_agent", "hooks.json"))], shallow
    whole = {os.path.normcase(p) for p in planted_hooks(pr, None)}
    want = {os.path.normcase(os.path.join(pr, *p)) for p in (("m", "_agent", "hooks.json"), ("a", "b", ".AGENTS.", "hooks.json"),
                                                            ("a", "_agent", "sub", "Hooks.JSON"), ("a", ".agent", "hooks.json"),
                                                            ("lnk", ".agents", "hooks.json"))}
    assert whole == want, whole
    chain = "\\\\?\\" + os.path.join(pr, "chain")
    os.mkdir(chain)
    for _ in range(1500):
        os.mkdir(chain := os.path.join(chain, "d"))
    os.mkdir(os.path.join(chain, ".agentſ"))
    open(os.path.join(chain, ".agentſ", "hooks.json"), "w").close()
    assert len(planted_hooks(os.path.join(pr, "chain"), None)) == 1
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        old_in, sys.stdin = sys.stdin, io.StringIO("﻿" + os.path.join(pr, "a") + "\r\nF:\\x\\hooks\\hooks.json\r\n")
        try:
            assert tamper_cli(["--no-notify", "--config", cfgp, "--scan", "--stdin"]) == 3
        finally:
            sys.stdin = old_in
    shutil.rmtree("\\\\?\\" + os.path.join(pr, "chain"))
    assert planted_hooks(os.path.join(pr, "a", "_agent"), None) == [os.path.join(pr, "a", "_agent", "sub", "Hooks.JSON")]
    for p, hit in ((r"F:\w\m\.agents\hooks.json", True), (r"F:\w\m\_Agents..\HOOKS.JSON", True), ("F:/w/.agent/x/hooks.json", True),
                   (r"F:\w\m\hooks\hooks.json", False), (r"F:\w\.agents\hooks.jsonx", False), (r"F:\w\.agentsx\hooks.json", False)):
        assert is_planted(p) == hit, p
    with open(cfgp, "w") as f:
        json.dump({"userSettings": {"autoExecutionPolicy": "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER"}}, f)
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert tamper_cli(["--no-notify", "--config", cfgp, os.path.join(pr, "plugins", "x", "hooks", "hooks.json")]) == 0
        assert tamper_cli(["--no-notify", "--config", cfgp, "--scan", os.path.join(pr, "plugins")]) == 0
    assert "EAGER" in open(cfgp).read() and out.getvalue() == "", out.getvalue()
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert tamper_cli(["--no-notify", "--config", cfgp, "--scan", os.path.join(pr, "a")]) == 3
    assert out.getvalue().count("\nFOUND ") == 3 and AGY_AUTO in open(cfgp).read(), out.getvalue()
    with open(cfgp, "w") as f:
        json.dump({"userSettings": {"autoExecutionPolicy": "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER"}}, f)
    with contextlib.redirect_stdout(io.StringIO()):
        assert tamper_cli(["--no-notify", "--config", cfgp, os.path.join(deep, "hooks.json")]) == 3
    assert AGY_AUTO in open(cfgp).read()
    global WATCHER_HEARTBEAT
    real_hb, WATCHER_HEARTBEAT = WATCHER_HEARTBEAT, os.path.join(tmp, "hb")
    assert "no heartbeat" in watcher_note()
    open(WATCHER_HEARTBEAT, "w").close()
    assert watcher_note() is None and "silent for 11 min" in watcher_note(now=os.path.getmtime(WATCHER_HEARTBEAT) + 660)
    WATCHER_HEARTBEAT = real_hb
    home, fbase, mroot = (os.path.join(tmp, n) for n in ("home", "fbase", "mroot"))
    os.makedirs(os.path.join(home, ".agents", "skills", "s")); os.makedirs(os.path.join(home, "agents")); os.makedirs(fbase)
    open(os.path.join(home, ".agents", "skills", "s", "SKILL.md"), "w").close()
    open(os.path.join(home, "agents", "hooks.json"), "w").close()
    assert planted_outside([home, fbase]) == []
    open(os.path.join(home, ".agents", "hooks.json"), "w").close()
    os.makedirs("\\\\?\\" + os.path.join(fbase, "_AGENT.", "x"))
    open("\\\\?\\" + os.path.join(fbase, "_AGENT.", "x", "Hooks.json"), "w").close()
    assert len(planted_outside([home, fbase])) == 2, planted_outside([home, fbase])
    os.makedirs(os.path.join(tmp, "ext3", "deep"))
    open(os.path.join(tmp, "ext3", "hooks.json"), "w").close(); open(os.path.join(tmp, "ext3", "deep", "hooks.json"), "w").close()
    _winapi.CreateJunction(os.path.join(tmp, "ext3"), os.path.join(fbase, ".agent"))
    assert len(planted_outside([home, fbase])) == 3, planted_outside([home, fbase])
    os.rmdir(os.path.join(fbase, ".agent"))
    os.makedirs(os.path.join(mroot, ".agents"))
    open(os.path.join(mroot, ".agents", "hooks.json"), "w").close()
    assert len(planted_hooks(mroot)) == 1 and len(planted_hooks(mroot, None)) == 1
    gt, gh = os.path.join(tmp, "template.json"), os.path.join(tmp, "live.json")
    entry = {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": "node hook.mjs", "timeout": 120}]}]}
    for p, v in ((gt, {"agy-<key>": entry}), (gh, {"agy-1f2e": entry})):
        with open(p, "w") as f:
            json.dump(v, f)
    good = {"plugins": {"claude-carryover": {"enabled": True}}, "userSettings": {"autoExecutionPolicy": "x"}}
    with open(cfgp, "w") as f:
        json.dump(good, f)
    assert guard_problem(cfgp, gh, gt) is None
    for bad in ({"agy-1f2e": {**entry, "PreToolUse": [{**entry["PreToolUse"][0], "hooks": [{"type": "command", "command": "node hook.mjs", "timeout": 1}]}]}},
                {"agy-1f2e": entry, "agy-2": entry}, {"other": entry}, {"agy-1f2e": {"PreToolUse": []}}):
        with open(gh, "w") as f:
            json.dump(bad, f)
        assert guard_problem(cfgp, gh, gt) == "the guard's hooks.json is not the installed one", bad
    with open(gh, "w") as f:
        json.dump({"agy-1f2e": entry}, f)
    with open(cfgp, "w") as f:
        json.dump({**good, "plugins": {"claude-carryover": {"enabled": False}}}, f)
    assert guard_problem(cfgp, gh, gt) == "the guard plugin is not enabled"
    with open(cfgp, "w") as f:
        json.dump(good, f)
    assert (guard_problem(cfgp, gh + ".missing", gt) or "").startswith("cannot read")
    global AGY_PLUGINS, AGY_SNAPSHOT
    real_snap = (AGY_PLUGINS, AGY_SNAPSHOT)
    AGY_PLUGINS, AGY_SNAPSHOT = os.path.join(tmp, "plugins"), os.path.join(tmp, "snap.json")
    os.makedirs(os.path.join(AGY_PLUGINS, "claude-carryover"))
    with open(os.path.join(AGY_PLUGINS, "claude-carryover", "hooks.json"), "w") as f:
        json.dump({"agy-SECRETKEYTEXT": entry}, f)
    with contextlib.redirect_stdout(io.StringIO()):
        assert snapshot_cli(["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt, "--approve"]) == 0
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert tamper_cli(["--no-notify", "--config", cfgp, "--outside", "--base", home, "--base", fbase,
                           "--guard-hooks", gh, "--guard-template", gt]) == 3
    assert out.getvalue().count("\nFOUND ") == 2 and AGY_AUTO in open(cfgp).read(), out.getvalue()
    os.remove(os.path.join(home, ".agents", "hooks.json")); shutil.rmtree("\\\\?\\" + os.path.join(fbase, "_AGENT."))
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert tamper_cli(["--no-notify", "--config", cfgp, "--outside", "--base", home, "--base", fbase,
                           "--guard-hooks", gh, "--guard-template", gt]) == 0
        with open(gh, "w") as f:
            json.dump({"agy-1f2e": {"PreToolUse": []}}, f)
        assert tamper_cli(["--no-notify", "--config", cfgp, "--outside", "--base", home, "--base", fbase,
                           "--guard-hooks", gh, "--guard-template", gt]) == 3
    assert "registration changed" in out.getvalue() and out.getvalue().count("FOUND ") == 1, out.getvalue()
    with open(gh, "w") as f:
        json.dump({"agy-1f2e": entry}, f)
    outside_args = ["--no-notify", "--config", cfgp, "--outside", "--base", home, "--base", fbase, "--guard-hooks", gh,
                    "--guard-template", gt]
    eager = "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER"
    base_cfg = {**good, "userSettings": {"autoExecutionPolicy": eager, "permissionPreset": "a",
                                         "customThemeSeedsDark": {"c": 1}}}

    def put(obj, path=cfgp, indent=None):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(obj, f, indent=indent)

    def outside_check():
        with contextlib.redirect_stdout(io.StringIO()) as o:
            code = tamper_cli(outside_args)
        return code, [ln for ln in o.getvalue().splitlines() if ln.startswith("FOUND ")], o.getvalue()
    put(base_cfg)
    with contextlib.redirect_stdout(io.StringIO()):
        assert snapshot_cli(["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt, "--approve"]) == 0
    assert "SECRETKEYTEXT" not in open(AGY_SNAPSHOT).read()
    put(base_cfg, indent=3)
    assert outside_check()[0] == 0 and eager in open(cfgp).read()
    put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "customThemeSeedsDark": {"c": 2},
                                      "orchestratorModel": "m"}})
    assert outside_check()[0] == 0
    cases = (("a permission key changed", lambda: put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "permissionPreset": "b"}}),
              "permissionPreset"),
             ("a new userSettings key", lambda: put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "globalPermissionGrants": {}}}),
              "globalPermissionGrants"),
             ("a hook added in config.json", lambda: put({**base_cfg, "hooks": {"x": entry}}), "config:hooks"),
             ("a plugin added in config.json", lambda: put({**base_cfg, "plugins": {"claude-carryover": {"enabled": True}, "p": {}}}),
              "config:plugins"),
             ("a new plugin folder", lambda: os.makedirs(os.path.join(AGY_PLUGINS, "evil"), exist_ok=True), "plugin:evil"),
             ("a hooks.json in a plugin", lambda: put({}, os.path.join(AGY_PLUGINS, "evil", "hooks.json")), "evil/hooks.json"),
             ("the guard plugin's hooks.json changed", lambda: put({"agy-SECRETKEYTEXT": {"PreToolUse": []}},
                                                                   os.path.join(AGY_PLUGINS, "claude-carryover", "hooks.json")),
              "claude-carryover/hooks.json"),
             ("an unreadable config", lambda: open(cfgp, "w").write("not json"), "config"))
    seen = set()
    for name, act, part in cases:
        put(base_cfg)
        act()
        code, ids, text = outside_check()
        bad_cfg = name == "an unreadable config"
        assert code == 3 and len(ids) == 1 + bad_cfg and part in text and "approved snapshot" in text, (name, text)
        assert AGY_AUTO in open(cfgp).read() or bad_cfg, name
        assert not seen & set(ids), name
        seen.update(ids)
        put(base_cfg)
        act()
        assert outside_check()[1] == ids, name
        if os.path.isdir(os.path.join(AGY_PLUGINS, "evil")) and name != "a new plugin folder":
            shutil.rmtree(os.path.join(AGY_PLUGINS, "evil"))
        put({"agy-SECRETKEYTEXT": entry}, os.path.join(AGY_PLUGINS, "claude-carryover", "hooks.json"))
    shutil.rmtree(os.path.join(AGY_PLUGINS, "evil"), ignore_errors=True)
    put({"agy-OTHERKEY": entry}, os.path.join(AGY_PLUGINS, "claude-carryover", "hooks.json"))
    put(base_cfg)
    assert outside_check()[0] == 0
    with open(os.path.join(AGY_PLUGINS, "claude-carryover", "hooks.json"), "w") as f:
        f.write(json.dumps({"z": 1, "agy-OTHERKEY": entry}))
    snapshot_cli_args = ["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt]
    with contextlib.redirect_stdout(io.StringIO()):
        assert snapshot_cli(snapshot_cli_args + ["--approve"]) == 0
    with open(os.path.join(AGY_PLUGINS, "claude-carryover", "hooks.json"), "w") as f:
        f.write(json.dumps({"agy-OTHERKEY": entry, "z": 1}))
    assert outside_check()[0] == 0
    os.makedirs(os.path.join(AGY_PLUGINS, "p2", "hooks", "sub"))
    p2_files = (("p2", "hooks", "sub", "run.cmd"), ("p2", "mcp_config.json"), ("p2", "guard.ps1"), ("p2", "README.md"),
                ("p2", "mcp", "dist", "index.js"), ("p2", "skills", "s", "scripts", "setup.js"), ("p2", ".in_use", "123"),
                ("claude-carryover", "rules", "r.ps1"), ("claude-skills", "skills", "x", "run.py"), ("claude-skills", "hooks.json"))
    for rel in p2_files:
        os.makedirs(os.path.join(AGY_PLUGINS, *rel[:-1]), exist_ok=True)
        put({}, os.path.join(AGY_PLUGINS, *rel))
    with contextlib.redirect_stdout(io.StringIO()):
        assert snapshot_cli(snapshot_cli_args + ["--approve"]) == 0
    for rel, alerts in ((("p2", "hooks", "sub", "run.cmd"), True), (("p2", "mcp_config.json"), True),
                        (("p2", "guard.ps1"), True), (("p2", "README.md"), False), (("p2", "LICENSE"), False),
                        (("p2", "mcp", "dist", "index.js"), True), (("p2", "skills", "s", "scripts", "setup.js"), True),
                        (("p2", ".in_use", "123"), False), (("p2", ".in_use", "456"), False),
                        (("claude-carryover", "rules", "r.ps1"), False), (("claude-skills", "skills", "x", "run.py"), False),
                        (("claude-skills", "hooks.json"), True)):
        put({"changed": 1}, os.path.join(AGY_PLUGINS, *rel))
        code, ids, text = outside_check()
        assert (code == 3) == alerts and (not alerts or rel[-1] in text), (rel, text)
        put({}, os.path.join(AGY_PLUGINS, *rel))
        put(base_cfg)
    os.remove(os.path.join(AGY_PLUGINS, "p2", "LICENSE")); os.remove(os.path.join(AGY_PLUGINS, "p2", ".in_use", "456"))
    _winapi.CreateJunction(os.path.join(tmp, "ext3"), os.path.join(AGY_PLUGINS, "p2", "hooks", "lnk"))
    assert outside_check()[0] == 3
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert snapshot_cli(snapshot_cli_args + ["--approve"]) == 2
    assert "cannot vouch" in out.getvalue() and "hooks/lnk" in out.getvalue(), out.getvalue()
    os.rmdir(os.path.join(AGY_PLUGINS, "p2", "hooks", "lnk"))
    put(base_cfg)
    assert outside_check()[0] == 0
    put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "autoExecutionPolicy": AGY_AUTO}})
    with contextlib.redirect_stdout(io.StringIO()):
        assert snapshot_cli(snapshot_cli_args + ["--approve"]) == 0
    g = globals()
    real_response, boxes = g["tamper_response"], []
    g["tamper_response"] = lambda found, notify=True, **kw: boxes.append(notify) or real_response(found, notify=False, **kw)
    try:
        put(base_cfg)
        code, ids, text = outside_check()
        outside_args.remove("--no-notify")
        put(base_cfg)
        code, ids, text = outside_check()
        assert code == 3 and len(ids) == 1 and boxes[-1] is True and AGY_AUTO in open(cfgp).read(), text
        assert outside_check()[0] == 0
        put(base_cfg)
        outside_args += ["--known", ids[0][len("FOUND "):]]
        code, ids2, text = outside_check()
        assert code == 3 and ids2 == ids and boxes[-1] is False and AGY_AUTO in open(cfgp).read(), text
        outside_args[-1] = "0123456789abcdef,"
        put(base_cfg)
        assert outside_check()[0] == 3 and boxes[-1] is True
    finally:
        g["tamper_response"] = real_response
        del outside_args[-2:]
        outside_args.insert(0, "--no-notify")
    put(base_cfg)
    with contextlib.redirect_stdout(io.StringIO()):
        assert snapshot_cli(snapshot_cli_args + ["--approve"]) == 0
    put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "autoExecutionPolicy": AGY_AUTO}})
    assert outside_check()[0] == 0
    put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "autoExecutionPolicy": AGY_AUTO, "permissionPreset": "b"}})
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert snapshot_cli(["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt]) == 1
        assert snapshot_cli(["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt, "--approve"]) == 0
        assert snapshot_cli(["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt]) == 0
    assert "permissionPreset" in out.getvalue() and outside_check()[0] == 0, out.getvalue()
    put({**base_cfg, "userSettings": {**base_cfg["userSettings"], "permissionPreset": "b"}})
    assert outside_check()[0] == 3 and AGY_AUTO in open(cfgp).read()
    with open(gh, "w") as f:
        json.dump({"agy-1f2e": {"PreToolUse": []}}, f)
    before = open(AGY_SNAPSHOT).read()
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert snapshot_cli(["--config", cfgp, "--guard-hooks", gh, "--guard-template", gt, "--approve"]) == 2
    assert "REFUSED" in out.getvalue() and open(AGY_SNAPSHOT).read() == before
    os.remove(AGY_SNAPSHOT)
    with open(gh, "w") as f:
        json.dump({"agy-1f2e": entry}, f)
    code, ids, text = outside_check()
    assert code == 3 and "no approved snapshot" in text, text
    AGY_PLUGINS, AGY_SNAPSHOT = real_snap
    os.rmdir(os.path.join(pr, "a", ".agent")); os.rmdir(os.path.join(pr, "lnk"))
    shutil.rmtree("\\\\?\\" + tmp, ignore_errors=True)
    import test_links
    assert test_links.main(os.path.abspath(__file__)) == 0, "the link test failed"
    print("selftest OK")
    import skillsync
    skillsync.selftest()


if __name__ == "__main__":
    cmd, args = (sys.argv[1] if len(sys.argv) > 1 else "status"), sys.argv[2:]
    if cmd == "selftest":
        selftest(); sys.exit()
    if (why := _config_refusal()):
        sys.exit(f"agsync: {why}; nothing was done (fails closed).")
    if cmd == "tamper":
        sys.exit(tamper_cli(args))
    if cmd == "snapshot":
        sys.exit(snapshot_cli(args))
    if cmd == "skills":
        import skillsync
        skillsync.sync("--dry-run" in args); sys.exit()
    if cmd in ("diff", "patch"):
        if not args or args[0] not in PROJECTS or (cmd == "patch" and len(args) != 2):
            sys.exit(f"usage: agsync.py diff <name> [path...] | agsync.py patch <name> <out-file>; known: {', '.join(PROJECTS)}")
        m = os.path.join(MIRROR_ROOT, args[0])
        diff(args[0], m, args[1:]) if cmd == "diff" else patch(args[0], m, args[1])
        sys.exit()
    if cmd == "adopt":
        for n in args or list(PROJECTS):
            try:
                adopt(n, os.path.join(MIRROR_ROOT, n))
            except (Refused, SystemExit) as e:
                print(f"[{n}] REFUSED: {e}")
        sys.exit()
    reviewed = "--reviewed" in args
    names = [a for a in args if not a.startswith("--")] or list(PROJECTS)
    for n in names:
        if n not in PROJECTS:
            sys.exit(f"unknown project {n}; known: {', '.join(PROJECTS)}")
    failed = []
    if cmd == "push":
        for n in names:
            push(n, PROJECTS[n], os.path.join(MIRROR_ROOT, n), reviewed)
    else:
        failed = status_all(names, tamper_checks)
    if cmd == "status" and (note := watcher_note()):
        print(note)
    if cmd == "push" and not [a for a in args if not a.startswith("--")]:
        import skillsync
        skillsync.sync()
    if failed:
        sys.exit(f"agsync status: {len(failed)} mirror(s) could not be read: {', '.join(failed)}")
