# -*- coding: utf-8 -*-
"""一键部署 jst-web 到 bj4:/opt/jst-web

用法：python -X utf8 D:\\DP\\jst-web\\deploy.py
"""
import io, os, tarfile, subprocess, sys

ROOT = r'D:\DP\jst-web'
TAR = os.path.join(ROOT, 'jst-web.tar.gz')
SKIP_PREFIX = ('_', 'jst-web.tar.gz', 'mk_test.py', 'mk_deploy.py', 'deploy.py', 'deploy.sh')


def pack():
    files = []
    for base, dirs, fs in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in ('data', '__pycache__')]
        for f in fs:
            p = os.path.join(base, f)
            rel = os.path.relpath(p, ROOT).replace('\\', '/')
            if rel.startswith(SKIP_PREFIX) or rel.endswith('.tar.gz'):
                continue
            files.append((p, rel))
    with tarfile.open(TAR, 'w:gz') as t:
        for p, rel in files:
            t.add(p, arcname=rel)
    print('打包 %d 文件 %d B' % (len(files), os.path.getsize(TAR)))
    return files


def run(cmd, **kw):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True,
                       encoding='utf-8', errors='replace', **kw)
    return r.returncode, (r.stdout or ''), (r.stderr or '')


def main():
    pack()
    rc, out, err = run('scp -o StrictHostKeyChecking=no "D:/DP/jst-web/jst-web.tar.gz" bj4:/tmp/jst-web.tar.gz')
    if rc:
        print('scp 失败', err[:300]); sys.exit(1)
    script = """#!/bin/bash
set -e
tar -xzf /tmp/jst-web.tar.gz -C /opt/jst-web
systemctl restart jst-web
sleep 2
echo "active=$(systemctl is-active jst-web)"
tail -n 5 /var/log/jst-web.log
"""
    io.open(os.path.join(ROOT, '_remote.sh'), 'w', newline='\n').write(script)
    rc, out, err = run('ssh bj4 "bash -s" < D:/DP/jst-web/_remote.sh')
    print(out.strip())
    if err.strip():
        print('[stderr]', err.strip()[:400])


if __name__ == '__main__':
    main()
