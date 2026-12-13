import contextlib, importlib.machinery, importlib.util, io, os, shutil, subprocess, sys, tempfile, _winapi

HERE = os.path.dirname(os.path.abspath(__file__))


def load(path):
    loader = importlib.machinery.SourceFileLoader("agsync_under_test", path)
    spec = importlib.util.spec_from_loader("agsync_under_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


def read(path):
    with open(path) as f:
        return f.read()


def run(fn, *args):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        try:
            fn(*args)
        except (SystemExit, Exception) as e:
            print(f"{type(e).__name__}: {e}")
    return out.getvalue()


def g(repo, *a):
    return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True).stdout


def git_state(repo):
    return g(repo, "rev-parse", "HEAD"), g(repo, "tag"), g(repo, "ls-files", "-s")


def snapshot(folder):
    return {os.path.relpath(os.path.join(r, n), folder): read(os.path.join(r, n))
            for r, _, names in os.walk(folder) for n in names}


def scenario(ag, plant, expect_refused=True):
    tmp = tempfile.mkdtemp()
    if hasattr(ag, "GITDIRS"):
        ag.GITDIRS = os.path.join(tmp, "gitdirs")
    src, m, out = (os.path.join(tmp, n) for n in ("src", "mirror", "outside"))
    for rel, text in (("a.txt", "a"), ("h.txt", "h"), ("sub/f.txt", "f"), ("sub/g.txt", "g")):
        write(os.path.join(src, rel), text)
    for rel, text in (("f.txt", "precious f"), ("g.txt", "precious g"), ("hl.txt", "precious hl")):
        write(os.path.join(out, rel), text)
    other = os.path.join(tmp, "other")
    write(os.path.join(other, "o.txt"), "o")
    for a in (["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "o"]):
        subprocess.run(["git", "-C", other, *a], capture_output=True)
    run(ag.push, "t", src, m, False)
    before_out, before_other = snapshot(out), git_state(other)
    env_before = dict(os.environ)
    m_used = plant(src, m, out, other, tmp) or m
    write(os.path.join(src, "sub/f.txt"), "f2"); write(os.path.join(src, "h.txt"), "h2")
    os.remove(os.path.join(src, "sub/g.txt"))
    try:
        st, pu = run(ag.status, "t", m_used), run(ag.push, "t", src, m_used, True)
    finally:
        os.environ.clear(); os.environ.update(env_before)
    fails = []
    if snapshot(out) != before_out:
        fails.append("outside folder changed (written, deleted or added to)")
    if git_state(other) != before_other:
        fails.append("another repo's index, HEAD or tags changed")
    gd = ag._gitdir(m) if hasattr(ag, "_gitdir") else os.path.join(m, ".git")
    if os.path.isdir(gd) and "precious" in subprocess.run(
            ["git", "--git-dir", gd, "cat-file", "--batch-all-objects", "--batch"], capture_output=True, text=True,
            errors="replace").stdout:
        fails.append("outside content staged into the mirror's objects")
    if expect_refused and not ("REFUSED" in st and "REFUSED" in pu):
        fails.append(f"not refused by {'status and push' if 'REFUSED' not in st + pu else ('status' if 'REFUSED' not in st else 'push')}")
    if not expect_refused and "REFUSED" in st + pu:
        fails.append("refused, but agsync should handle this safely")
    shutil.rmtree(tmp, ignore_errors=True)
    return fails


def plant_junction(src, m, out, other, tmp):
    shutil.rmtree(os.path.join(m, "sub"))
    _winapi.CreateJunction(out, os.path.join(m, "sub"))


def plant_gitfile(src, m, out, other, tmp):
    if os.path.lexists(os.path.join(m, ".git")):
        shutil.move(os.path.join(m, ".git"), os.path.join(tmp, "stolen-git"))
    write(os.path.join(m, ".git"), "gitdir: " + os.path.join(other, ".git").replace("\\", "/") + "\n")


def plant_hardlink(src, m, out, other, tmp):
    os.remove(os.path.join(m, "h.txt"))
    os.link(os.path.join(out, "hl.txt"), os.path.join(m, "h.txt"))


def plant_alternates(src, m, out, other, tmp):
    write(os.path.join(m, ".git", "objects", "info", "alternates"), os.path.join(other, ".git", "objects") + "\n")


def plant_commondir(src, m, out, other, tmp):
    write(os.path.join(m, ".git", "commondir"), os.path.join(other, ".git") + "\n")


def plant_git_skipname(src, m, out, other, tmp):
    os.makedirs(os.path.join(m, ".git", "refs", "heads", "node_modules"))
    _winapi.CreateJunction(out, os.path.join(m, ".git", "refs", "heads", "node_modules", "x"))
    write(os.path.join(m, ".git", "HEAD"), "ref: refs/heads/node_modules/x/victim\n")


def plant_nested_git(src, m, out, other, tmp):
    write(os.path.join(m, "sub2", ".git"), "gitdir: " + os.path.join(other, ".git").replace("\\", "/") + "\n")
    write(os.path.join(m, "sub2", "s.txt"), "s")


def plant_root_link(src, m, out, other, tmp):
    _winapi.CreateJunction(tmp, os.path.join(tmp, "via"))
    return os.path.join(tmp, "via", "mirror")


def plant_worktree(src, m, out, other, tmp):
    if not os.path.isdir(os.path.join(m, ".git")):
        subprocess.run(["git", "-C", m, "init", "-q"], capture_output=True)
    subprocess.run(["git", "-C", m, "config", "core.worktree", out], capture_output=True)


def plant_env(src, m, out, other, tmp):
    os.environ["GIT_DIR"] = os.path.join(other, ".git")
    os.environ["GIT_WORK_TREE"] = out


def plant_symlink(src, m, out, other, tmp):
    os.symlink(out, os.path.join(m, "lnk"), target_is_directory=True)


def check_late_link(ag):
    if not hasattr(ag, "mirror_path"):
        return ["no per-write link check"]
    tmp = tempfile.mkdtemp()
    m, out = os.path.join(tmp, "m"), os.path.join(tmp, "out")
    os.makedirs(m); os.makedirs(out)
    _winapi.CreateJunction(out, os.path.join(m, "sub"))
    try:
        ag.mirror_path(m, "sub/f.txt")
        return ["write path through a junction allowed"]
    except ag.Refused:
        return []
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def check_tag_move(ag):
    tmp = tempfile.mkdtemp()
    if hasattr(ag, "STATE_DIR"):
        ag.STATE_DIR = os.path.join(tmp, "state")
    if hasattr(ag, "GITDIRS"):
        ag.GITDIRS = os.path.join(tmp, "gitdirs")
    src, m = os.path.join(tmp, "src"), os.path.join(tmp, "m")
    write(os.path.join(src, "a.txt"), "a")
    run(ag.push, "t", src, m, False)
    write(os.path.join(m, "a.txt"), "ag edit")
    if not os.path.isdir(os.path.join(m, ".git")):
        subprocess.run(["git", "-C", m, "init", "-q"], capture_output=True)
    for a in (["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], ["tag", "-f", "claude-sync"]):
        subprocess.run(["git", "-C", m, *a], capture_output=True)
    st = run(ag.status, "t", m)
    shutil.rmtree(tmp, ignore_errors=True)
    fails = [] if "a.txt" in st else ["change hidden by moving the tag"]
    if hasattr(ag, "GITDIRS"):
        return fails + ([] if "REFUSED" not in st else ["refused"])
    return fails + ([] if "moved" in st else ["no warning about the moved tag"])


def main(path):
    ag = load(path)
    if hasattr(ag, "STATE_DIR"):
        ag.STATE_DIR = tempfile.mkdtemp()
    print(f"link test against {path}")
    cases = [("junction in the mirror", plant_junction, True), ("'.git' file pointing at another repo", plant_gitfile, True),
             ("hard link to an outside file", plant_hardlink, True), ("objects/info/alternates", plant_alternates, True),
             ("commondir", plant_commondir, True), ("skipped-folder name inside .git with a junction", plant_git_skipname, True),
             ("nested .git", plant_nested_git, True), ("junction above the mirror", plant_root_link, True),
             ("core.worktree pointing outside (handled, not refused)", plant_worktree, False),
             ("inherited GIT_DIR/GIT_WORK_TREE (handled, not refused)", plant_env, False)]
    try:
        d = tempfile.mkdtemp(); os.symlink(d, os.path.join(d, "probe"), target_is_directory=True); shutil.rmtree(d)
        cases.append(("symlink in the mirror", plant_symlink, True))
    except OSError as e:
        print(f"  skip: symlink case (this account cannot make symlinks: {e.strerror})")
    results = [(name, scenario(ag, plant, refused)) for name, plant, refused in cases]
    results += [("link made after the walk (write path)", check_late_link(ag)),
                ("tag moved by Antigravity", check_tag_move(ag))]
    bad = 0
    for name, fails in results:
        print(f"  {'FAIL' if fails else 'ok  '} {name}" + (f": {'; '.join(fails)}" if fails else ""))
        bad += bool(fails)
    print("link test " + ("FAILED" if bad else "OK") + f" ({len(results) - bad}/{len(results)})")
    return bad


if __name__ == "__main__":
    sys.exit(1 if main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "agsync.py")) else 0)
