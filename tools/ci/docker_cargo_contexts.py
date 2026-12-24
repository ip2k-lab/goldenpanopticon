"""Check that every Docker build stage that copies a Cargo manifest can parse it.

CI builds no images, so a manifest that names a file the Dockerfile does not
copy (an explicit [[example]], [[bench]] or [[test]] path, say) passes CI and
fails only at `docker build`. For each such stage this assembles the stage's
COPY set in a scratch directory and runs `cargo fetch --locked`, which parses
the manifest and discovers targets without compiling anything. (`cargo tree`
and `cargo metadata` do not validate target paths, so they miss this.)

Usage: python3 tools/ci/docker_cargo_contexts.py [REPO_ROOT]
"""
import argparse
from pathlib import Path, PurePosixPath
import shlex
import shutil
import subprocess
import sys
import tempfile


def instructions(text):
    """Yield (KEYWORD, args) for a Dockerfile, joining continuation lines."""
    pending = ''
    for raw in text.splitlines():
        line = raw.strip()
        if not pending and (not line or line.startswith('#')):
            continue
        if line.endswith('\\'):
            pending += line[:-1] + ' '
            continue
        line = pending + line
        pending = ''
        keyword, _, rest = line.partition(' ')
        yield keyword.upper(), rest.strip()
    if pending:
        keyword, _, rest = pending.strip().partition(' ')
        yield keyword.upper(), rest.strip()


def cargo_stages(text):
    """Return one dict per stage that copies a Cargo.toml from the build context.

    Each dict has `copies`, a list of (sources, dest, workdir).
    """
    stages = []
    stage = None
    for keyword, rest in instructions(text):
        if keyword == 'FROM':
            stage = {'copies': [], 'workdir': '/', 'cargo': False}
            stages.append(stage)
        elif stage is None:
            continue
        elif keyword == 'WORKDIR':
            stage['workdir'] = str(PurePosixPath(stage['workdir']) / rest)
        elif keyword == 'COPY':
            words = shlex.split(rest)
            if any(w.startswith('--from') for w in words):
                continue
            paths = [w for w in words if not w.startswith('--')]
            sources, dest = paths[:-1], paths[-1]
            stage['copies'].append((sources, dest, stage['workdir']))
            if any(PurePosixPath(s).name == 'Cargo.toml' for s in sources):
                stage['cargo'] = True
    return [s for s in stages if s['cargo']]


def context_for(dockerfile, sources, root):
    """The Dockerfile's own directory if it holds every source, else the repo root."""
    here = dockerfile.parent
    if all((here / s).exists() for s in sources):
        return here
    return root


def assemble(stage, context, into):
    """Copy a stage's COPY set into `into`, which stands for the stage's WORKDIR."""
    workdir = None
    for sources, dest, wd in stage['copies']:
        workdir = workdir or wd
        target = PurePosixPath(wd) / dest
        try:
            relative = target.relative_to(workdir)
        except ValueError:
            continue  # Outside the cargo working directory.
        base = into / relative
        many = len(sources) > 1 or dest.endswith('/')
        for source in sources:
            path = context / source
            if not path.exists():
                raise FileNotFoundError(f'COPY source missing from the build context: {source}')
            if path.is_dir():
                shutil.copytree(path, base, dirs_exist_ok=True)
            else:
                out = base / path.name if many or base.is_dir() else base
                out.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, out)


def check(root, cargo='cargo'):
    failures = []
    checked = 0
    for dockerfile in sorted(root.rglob('Dockerfile*')):
        if any(part in ('node_modules', 'target', '.claude', '.git') for part in dockerfile.relative_to(root).parts):
            continue
        for index, stage in enumerate(cargo_stages(dockerfile.read_text())):
            sources = [s for copy in stage['copies'] for s in copy[0]]
            context = context_for(dockerfile, sources, root)
            name = f'{dockerfile.relative_to(root)} stage {index}'
            with tempfile.TemporaryDirectory() as scratch:
                assemble(stage, context, Path(scratch))
                command = [cargo, 'fetch', '--locked']
                result = subprocess.run(command, cwd=scratch, capture_output=True, text=True)
            checked += 1
            if result.returncode != 0:
                failures.append((name, result.stderr.strip().splitlines()[:3]))
            print(f"{'ok  ' if result.returncode == 0 else 'FAIL'} {name}")
    return checked, failures


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('root', nargs='?', default=Path(__file__).resolve().parents[2], type=Path)
    args = parser.parse_args()
    checked, failures = check(args.root.resolve())
    for name, lines in failures:
        print(f'{name}:', *lines, sep='\n  ', file=sys.stderr)
    if checked == 0:
        print('no Dockerfile copies a Cargo manifest; the check found nothing to do', file=sys.stderr)
        return 1
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
