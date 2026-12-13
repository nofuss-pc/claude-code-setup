"""Generic leak scan anyone can run on this repository (also run in CI): IPv4 and IPv6 addresses, email addresses,
Windows user-profile paths, phone-serial-like tokens and high-entropy strings. Each allowed hit below has a reason.
usage: python -I tools/generic-scan.py [root]   (exit 1 on any hit that is not allowed)"""
import math
import os
import re
import sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else '.'
SKIP_DIRS = {'.git', 'node_modules'}

CHECKS = [
    ('ipv4', re.compile(r'(?<![\w.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\w.])')),
    ('ipv6', re.compile(r'(?<![\w:])(?:[0-9a-fA-F]{1,4}:){4,7}[0-9a-fA-F]{1,4}(?![\w:])')),
    ('email', re.compile(r'[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}')),
    ('user path', re.compile(r'(?i)[A-Z]:[\\/]+Users[\\/]+(?!user\b|someone\b|x\b|me\b|T\b|Public\b|<)[^\\/\s"\'`<>]+')),
    ('serial-like', re.compile(r'\b(?=[A-Z0-9]{11}\b)(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])R[0-9A-Z]{10}\b')),
]
# Allowed hits: (check, regex the matched text must fully match, reason)
ALLOW = [
    ('ipv4', r'127\.0\.0\.1|0\.0\.0\.0', 'loopback and any-address'),
    ('ipv4', r'203\.0\.113\.\d+|198\.51\.100\.\d+|192\.0\.2\.\d+', 'documentation ranges (RFC 5737)'),
    ('ipv4', r'1\.1\.1\.1|8\.8\.8\.8', 'public resolvers used as examples'),
    ('email', r'noreply@anthropic\.com', 'commit trailer form named in docs'),
    ('email', r'[\w.+-]+@(?:example\.(?:com|org|invalid)|[\w-]+\.invalid)', 'example and reserved domains'),
    ('email', r'u:pw@h/db', 'a test connection string'),
    ('email', r'[\w.+-]+@(?:[\w-]+\.)*example', 'the reserved example name (ssh test rows)'),
]
ENTROPY_MIN_LEN, ENTROPY_MIN = 32, 4.5
TOKEN = re.compile(r'[A-Za-z0-9+/_=-]{32,}')
HEX_ONLY = re.compile(r'^[0-9a-f]{32,64}$')  # git SHAs and SHA-256 hashes (pinned refs)


def entropy(s):
    n = len(s)
    return -sum(c / n * math.log2(c / n) for c in (s.count(x) for x in set(s)))


def allowed(check, text):
    return any(c == check and re.fullmatch(rx, text) for c, rx, _ in ALLOW)


bad = []
for dp, dn, fn in os.walk(ROOT):
    dn[:] = [d for d in dn if d not in SKIP_DIRS]
    for f in fn:
        p = os.path.join(dp, f)
        rel = os.path.relpath(p, ROOT).replace('\\', '/')
        if rel == 'tools/generic-scan.py':
            continue
        try:
            text = open(p, encoding='utf-8').read()
        except (UnicodeDecodeError, OSError) as e:
            bad.append((rel, 0, 'not text', str(e)[:80]))
            continue
        for i, line in enumerate(text.splitlines(), 1):
            for name, rx in CHECKS:
                for m in rx.finditer(line):
                    if name == 'email' and m.group(0).endswith(('.ts', '.tsx', '.js', '.json', '.md', '.ps1')):
                        continue
                    if not allowed(name, m.group(0)):
                        bad.append((rel, i, name, m.group(0)))
            for m in TOKEN.finditer(line):
                t = m.group(0)
                if HEX_ONLY.match(t) or entropy(t) < ENTROPY_MIN or 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' in t.upper():  # an alphabet table, not a secret
                    continue
                bad.append((rel, i, 'high entropy', t[:12] + '...'))
for b in bad:
    print('HIT', *b)
print(f'generic-scan: {len(bad)} hit(s)')
sys.exit(1 if bad else 0)
