#!/bin/sh
set -eu
cd "$(dirname "$0")"
python3 - <<'PY'
import os, socket, subprocess, tempfile
from pathlib import Path
assert 'jobs = 2' in Path('.cargo/config.toml').read_text()
with tempfile.TemporaryDirectory(dir="/tmp") as tmp, socket.socket(socket.AF_UNIX) as sock:
    home = Path(tmp)
    for name,script in [('cargo','echo "${CARGO_BUILD_JOBS-default} $*"'),('uname','echo Darwin'),('nice','echo "$1 $2"; shift 2; exec "$@"')]:
        p=home/name
        p.write_text('#!/bin/sh\n'+script+'\n')
        p.chmod(0o700)
    env=dict(HOME=tmp, PATH=tmp+':/usr/bin:/bin')
    def run(*args, **extra):
        return subprocess.check_output(['sh','cargo-local.sh',*args],text=True,env={**env,**extra}).strip()
    assert run('build')=='default build'
    path=home/'Library/Caches/CmeMonitorAtas/mbo.sock'
    path.parent.mkdir(parents=True)
    sock.bind(str(path))
    assert run('test','--locked')=='-n 10\n1 test --locked'
    assert run('check',CARGO_BUILD_JOBS='3')=='-n 10\n3 check'
    assert run('run','--release')=='default run --release'
    assert run('build','-j','4')=='-n 10\n1 build -j 4'
print('cargo scheduling ok')
PY
