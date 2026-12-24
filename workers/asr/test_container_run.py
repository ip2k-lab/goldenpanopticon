"""Exercise the standalone CPU launcher without starting a container."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class CpuContainerLauncherTest(unittest.TestCase):
    def test_local_archive_uses_cpu_without_gpu_arguments(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            archive = base / 'archive'
            runtime = base / 'runtime'
            bin_dir = base / 'bin'
            for path in (archive, runtime, bin_dir):
                path.mkdir()
            manifest = archive / 'input.json'
            manifest.write_text('{}')
            capture = base / 'args'
            docker = bin_dir / 'docker'
            docker.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE"\n')
            docker.chmod(0o755)
            realpath = bin_dir / 'realpath'
            realpath.write_text(f'#!{sys.executable}\nimport pathlib, sys\nprint(pathlib.Path(sys.argv[-1]).resolve())\n')
            realpath.chmod(0o755)
            # Avoid making this test depend on the CI runner's disk capacity.
            du = bin_dir / 'du'
            du.write_text('#!/bin/sh\nprintf "1\\truntime\\n"\n')
            du.chmod(0o755)
            df = bin_dir / 'df'
            df.write_text('#!/bin/sh\nprintf "header\\nx 1 1 99999999999\\n"\n')
            df.chmod(0o755)
            env = dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}', CAPTURE=str(capture),
                       TF2_ASR_ARCHIVE_ROOT=str(archive), TF2_ASR_RUNTIME_ROOT=str(runtime),
                       TF2_ASR_CPU_THREADS='2')
            launcher = Path(__file__).with_name('container-run.sh')
            subprocess.run([str(launcher), str(manifest), str(archive / 'out.json'), 'cpu'],
                           env=env, check=True)
            args = capture.read_text().splitlines()
            self.assertNotIn('--gpus', args)
            self.assertIn('--device', args)
            self.assertIn('cpu', args)
            self.assertIn(f'type=bind,src={runtime},dst=/runtime,readonly', args)
            self.assertIn('--cpus=2', args)


if __name__ == '__main__':
    unittest.main()
