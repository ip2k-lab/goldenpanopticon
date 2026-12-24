import tempfile
import unittest
from pathlib import Path
from docker_cargo_contexts import assemble, cargo_stages, context_for

DOCKERFILE = '''# synthetic
FROM rust:1 AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY --chmod=0644 policy.json ./policy.json
COPY src ./src
COPY --from=other /x /x
RUN cargo build --locked \\
    --release
FROM debian:slim
COPY --from=build /build/target/release/app /usr/local/bin/app
COPY Cargo.toml /elsewhere/
'''


class DockerCargoContextsTest(unittest.TestCase):
    def test_only_stages_copying_a_manifest_are_kept(self):
        stages = cargo_stages(DOCKERFILE)
        self.assertEqual(len(stages), 2)
        self.assertEqual(stages[0]['copies'][0], (['Cargo.toml', 'Cargo.lock'], './', '/build'))
        self.assertEqual(len(stages[0]['copies']), 3)  # --from copies are not context files

    def test_assembles_the_copy_set_relative_to_workdir(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            context = root / 'extractor'
            (context / 'src').mkdir(parents=True)
            (context / 'examples').mkdir()
            for name in ('Cargo.toml', 'Cargo.lock', 'policy.json', 'src/lib.rs', 'examples/x.rs'):
                (context / name).write_text('')
            dockerfile = context / 'Dockerfile'
            dockerfile.write_text(DOCKERFILE)
            stage = cargo_stages(DOCKERFILE)[0]
            sources = [s for copy in stage['copies'] for s in copy[0]]
            self.assertEqual(context_for(dockerfile, sources, root), context)
            into = root / 'out'
            into.mkdir()
            assemble(stage, context, into)
            files = sorted(str(p.relative_to(into)) for p in into.rglob('*') if p.is_file())
            # examples/ is not in the COPY set, which is exactly what the check must reproduce.
            self.assertEqual(files, ['Cargo.lock', 'Cargo.toml', 'policy.json', 'src/lib.rs'])

    def test_repo_root_context_when_sources_are_prefixed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'extractor').mkdir()
            (root / 'extractor/Cargo.toml').write_text('')
            dockerfile = root / 'apps/Dockerfile'
            dockerfile.parent.mkdir()
            dockerfile.write_text('')
            self.assertEqual(context_for(dockerfile, ['extractor/Cargo.toml'], root), root)


if __name__ == '__main__':
    unittest.main()
