#!/usr/bin/env python3
"""Removes the Shoonya / Prism / ICICI login credentials (open-review-items.md item 67) from git history, in a SEPARATE mirror clone.

Nothing is pushed and the working repository is not changed. The values are read at run time from icici/.env and from the old versions of the files
that hard-coded them; this script holds none of them and never prints one.

Usage:  python3 -I icici/scripts/claude/purge-history-secrets.py <new work directory> [path to git-filter-repo]
Exit 0 only when the rewritten history was verified: same commit count, the tree of main unchanged, and no value left in any object.
"""
import os
import re
import subprocess
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
# Files that hard-coded the credentials at some point in history.
SOURCES = re.compile(r'^icici/(src/prism\.ts|src/prism/RestAPI\.ts|src/trade/[^/]+\.ts|src/breeze\.ts|src/multiple_browsers\.ts|breeze\.py|icici\.py|icici\.js|test\.py)$')
# server.ts held one session token literal; only that key is taken from it (its other literals are test data).
SERVER_TS = 'icici/src/server.ts'
KEYS = r'pass(?:wd|word)?|secret_?(?:code|key)?|app_?key|api_?(?:key|secret)|session_?(?:token|key)|access_?token|dob|pan|totp(?:_?(?:key|secret))?|otp_?secret|vendor_?code|client_?id|user_?id|username|uid'
LITERAL = re.compile(r'''(?i)\b(%s)\b["']?\s*[:=]\s*["']([^"'\n$<>{}]{5,})["']''' % KEYS)


def git(repo, *args, check=True):
    r = subprocess.run(['git', '-C', repo] + list(args), capture_output=True, text=True, errors='replace')
    if check and r.returncode != 0:
        sys.exit(f'git {args[0]} failed: {r.stderr.strip()[:300]}')
    return r.stdout


def blobs(repo):
    """(sha, path, bytes) of every blob reachable from any ref."""
    paths = {}
    for line in git(repo, 'rev-list', '--all', '--objects').split('\n'):
        parts = line.split(' ', 1)
        if len(parts) == 2:
            paths.setdefault(parts[0], parts[1])
    proc = subprocess.Popen(['git', '-C', repo, 'cat-file', '--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    for sha, path in paths.items():
        proc.stdin.write((sha + '\n').encode())
        proc.stdin.flush()
        header = proc.stdout.readline().split()
        if len(header) < 3:
            continue
        data = proc.stdout.read(int(header[2]) + 1)[:-1]
        if header[1] == b'blob':
            yield sha, path, data
    proc.stdin.close()


def collect_values():
    values = set()
    env_path = os.path.join(REPO, 'icici', '.env')
    for line in open(env_path):
        m = re.match(r'^PRISM_[A-Z_]+=(.*)$', line.strip())
        if m and len(m.group(1).strip().strip('"\'')) >= 5:
            values.add(m.group(1).strip().strip('"\''))
    for _sha, path, data in blobs(REPO):
        if not (SOURCES.match(path) or path == SERVER_TS):
            continue
        for m in LITERAL.finditer(data.decode('utf-8', 'replace')):
            key = m.group(1).lower().replace('_', '')
            if path == SERVER_TS and key != 'sessiontoken':
                continue
            values.add(m.group(2))
    return values


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    work = os.path.abspath(sys.argv[1])
    filter_repo = sys.argv[2] if len(sys.argv) > 2 else 'git-filter-repo'
    if work.startswith(REPO + os.sep):
        sys.exit('the work directory must be outside the repository')
    os.makedirs(work, mode=0o700, exist_ok=False)

    values = collect_values()
    # A value that the current code still contains would change main's files: it is left in history and reported (by length only).
    kept = {v for v in values if subprocess.run(['git', '-C', REPO, 'grep', '-q', '-F', '-e', v, 'main'], capture_output=True).returncode == 0}
    values -= kept
    print(f'{len(values)} credential values to remove; {len(kept)} also present in the current files and left alone (lengths {sorted(len(v) for v in kept)})')

    mirror = os.path.join(work, 'stock.git')
    subprocess.run(['git', 'clone', '--quiet', '--mirror', '--no-local', REPO, mirror], check=True)
    # Only main is published: other refs of the local clone are dropped so they cannot keep the old objects.
    for ref in git(mirror, 'for-each-ref', '--format=%(refname)').split():
        if ref != 'refs/heads/main':
            git(mirror, 'update-ref', '-d', ref)
    before_tree = git(mirror, 'rev-parse', 'main^{tree}').strip()
    before_count = git(mirror, 'rev-list', '--count', 'main').strip()

    rules = os.path.join(work, 'replacements.txt')
    with open(os.open(rules, os.O_WRONLY | os.O_CREAT, 0o600), 'w') as f:
        for v in sorted(values, key=len, reverse=True):
            f.write(f'literal:{v}==>REMOVED-CREDENTIAL\n')
    try:
        subprocess.run([filter_repo, '--force', '--replace-text', rules, '--replace-message', rules], cwd=mirror, check=True, stdout=subprocess.DEVNULL)
    finally:
        os.remove(rules)

    after_tree = git(mirror, 'rev-parse', 'main^{tree}').strip()
    after_count = git(mirror, 'rev-list', '--count', 'main').strip()
    needles = [v.encode() for v in values]
    left = sum(1 for _s, _p, data in blobs(mirror) if any(n in data for n in needles))
    log = git(mirror, 'log', '--all', '--format=%B')
    left += sum(1 for v in values if v in log)
    print(f'commits {before_count} -> {after_count}; tree of main {"unchanged" if before_tree == after_tree else "CHANGED"}; objects still holding a value: {left}')
    print(f'rewritten repository: {mirror}')
    print(f'new main: {git(mirror, "rev-parse", "--short", "main").strip()} (old: {git(REPO, "rev-parse", "--short", "main").strip()}); old -> new ids: {mirror}/filter-repo/commit-map')
    sys.exit(0 if before_tree == after_tree and before_count == after_count and left == 0 else 1)


if __name__ == '__main__':
    main()
