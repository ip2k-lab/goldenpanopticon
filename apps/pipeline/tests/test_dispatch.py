import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import dispatch

REAL_RUN = dispatch.subprocess.run
# The 0.3.0 binary's sha256 and the production decoder library's (the deployment pins).
LEGACY_EXTRACTOR = "345a4b340ef95e84e487ec07199859a3d8e735eb6a3c9bedc7675a1f25b5dea8"
PRODUCTION_LIBOPUS = "b9b1c55e42d607ec1fe5f8fa4b1418d6bf6a342db5488551e9b2343bd847589c"


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent, prefix=".speech-unit-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.raw = self.root / "raw"
        self.raw.mkdir()
        self.args = SimpleNamespace(root=self.root, extractor=str(self.root / "tf2-extract"), model_dir=self.root, aligner=None,
                                    worker=self.root / "worker", device="cuda", cpu_threads=4, gpu_uuid="test", language="en", demo=None, limit=None,
                                    min_free_gib=0, max_wall_seconds=30, alignment_model_dir=self.root, alignment_revision="test")
        self.args.worker.write_text("asr")
        self.declare("1" * 64)
        (self.root / "receipt.json").write_text("{}")
        self.temp_audio = self.root / "source"
        self.temp_audio.write_bytes(b"synthetic")
        self.sha = dispatch.digest(self.temp_audio)
        self.input = self.raw / (self.sha + ".dem")
        self.temp_audio.rename(self.input)
        self.obj = dict(sha256=self.sha, path="raw/" + self.input.name, bytes=self.input.stat().st_size, listing_ts=1700000000)
        dispatch.write_json(self.raw / "index.json", {"schema_version": 1, "objects": [self.obj]})
        self.session = self.root / "derived/sessions" / self.sha
        self.events = []
        self.partial = False
        self.schema = 2
        self.audio = {"one.wav": b"test", "mix.wav": b"mix"}
        self.ids = ["t1"]
        self.tx_path = "one.wav"
        self.source_sha = None
        self.on_extract = None

    def declare(self, revision, build="synthetic build 1"):
        # A stand-in extractor: only its --output-revision answer runs for real.
        script = Path(self.args.extractor)
        script.write_text(f"#!/bin/sh\n# {build}\n[ \"$1\" = --output-revision ] && echo {revision}\n")
        script.chmod(0o755)

    def command(self, args, check, **kwargs):
        if args[-1] == "--output-revision":
            return REAL_RUN(args, check=check, **kwargs)
        if "--out" in args:
            self.events.append("extract")
            assert args[args.index("--audio") + 1] == "wav"
            target = Path(args[args.index("--out") + 1])
            target.mkdir()
            if self.on_extract:
                self.on_extract()
            dispatch.write_json(target / "manifest.json", {"schema_version": self.schema, "extractor_version": f"synthetic {self.schema}",
                                "audio_format": "wav_pcm16", "source": {"sha256": self.source_sha or Path(args[-1]).name[:-4]},
                                "status": "partial" if self.partial else "complete", "mix": {"path": "mix.wav"},
                                "transmissions": [{"id": i, "path": self.tx_path} for i in self.ids]})
            for name, body in self.audio.items():
                (target / name).write_bytes(body)
        else:
            is_align = "--input" in args
            self.events.append("align" if is_align else "asr")
            Path(args[args.index("--output")+1]).write_text(json.dumps({"transmission_id": "t1",
                     "status": "ok", "aligned": is_align}) + "\n")

    def run_worker(self):
        with patch.object(dispatch.subprocess, "run", side_effect=self.command), contextlib.redirect_stdout(io.StringIO()):
            return dispatch.dispatch(self.args)


class PipelineTest(Fixture):
    def test_cpu_mode_has_distinct_product_identity_and_passes_worker_options(self):
        cuda_revision = dispatch.revisions(self.args)[-1]
        self.args.device, self.args.cpu_threads, self.args.gpu_uuid = 'cpu', 2, None
        self.assertNotEqual(dispatch.revisions(self.args)[-1], cuda_revision)
        with patch.object(dispatch.subprocess, 'run', side_effect=self.command) as invoke, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(dispatch.dispatch(self.args), 0)
        worker = next(c.args[0] for c in invoke.call_args_list if '--manifest' in c.args[0])
        self.assertEqual(worker[worker.index('--device') + 1], 'cpu')
        self.assertEqual(worker[worker.index('--cpu-threads') + 1], '2')
        self.assertNotIn('--gpu-uuid', worker)

    def test_revision_upgrade_and_repair(self):
        self.assertEqual(self.run_worker(), 0)
        first = json.loads((self.session / "ready.json").read_text())
        manifest = json.loads((self.session / "manifest.json").read_text())
        self.assertEqual(manifest["source"]["session_at"], "2023-11-14T22:13:20+00:00")
        self.assertTrue((self.session / manifest["transmissions"][0]["path"]).is_file())
        self.run_worker()
        self.assertEqual(self.events, ["extract", "asr"])
        self.args.aligner = self.root / "aligner"
        self.args.aligner.write_text("aligner")
        self.run_worker()
        second = json.loads((self.session / "ready.json").read_text())
        self.assertNotEqual(first["pipeline_revision"], second["pipeline_revision"])
        self.assertEqual(self.events.count("extract"), 1)
        self.assertTrue(json.loads((self.session / "predictions.jsonl").read_text())["aligned"])
        (self.session / "predictions.jsonl").unlink()
        self.run_worker()
        self.assertEqual(dispatch.digest(self.session / "predictions.jsonl"), second["predictions_sha256"])

    def test_opt_in_decoder_library_invalidates_extraction_and_repeat_resumes(self):
        self.run_worker()
        legacy = json.loads((self.session / "ready.json").read_text())
        library = self.root / "libopus.so"
        library.write_bytes(b"synthetic codec v1")
        self.args.extractor_runtime_library = library
        self.run_worker()
        first = json.loads((self.session / "ready.json").read_text())
        self.assertNotEqual(legacy["pipeline_revision"], first["pipeline_revision"])
        self.assertEqual(self.events, ["extract", "asr", "extract", "asr"])
        self.run_worker()
        self.assertEqual(self.events, ["extract", "asr", "extract", "asr"])
        library.write_bytes(b"synthetic codec v2")
        self.run_worker()
        second = json.loads((self.session / "ready.json").read_text())
        self.assertNotEqual(first["pipeline_revision"], second["pipeline_revision"])
        self.assertEqual(self.events, ["extract", "asr", "extract", "asr", "extract", "asr"])
        self.assertEqual(len(list((self.session / "products").iterdir())), 3)

    def test_rebuilt_extractor_with_same_declared_output_reprocesses_nothing(self):
        self.run_worker()
        marker = (self.session / "ready.json").read_bytes()
        first_binary = dispatch.digest(Path(self.args.extractor))
        self.declare("1" * 64, build="synthetic build 2")
        self.assertNotEqual(dispatch.digest(Path(self.args.extractor)), first_binary)
        self.run_worker()
        self.assertEqual(self.events, ["extract", "asr"])
        self.assertEqual((self.session / "ready.json").read_bytes(), marker)
        self.declare("2" * 64, build="synthetic build 3")
        self.run_worker()
        self.assertEqual(self.events, ["extract", "asr", "extract", "asr"])
        self.assertNotEqual(json.loads((self.session / "ready.json").read_text())["pipeline_revision"],
                            json.loads(marker)["pipeline_revision"])

    def test_product_records_binary_provenance(self):
        library = self.root / "libopus.so"
        library.write_bytes(b"synthetic codec")
        self.args.extractor_runtime_library = library
        self.run_worker()
        extraction = dispatch.revisions(self.args)[0]
        record = json.loads((self.session / "products" / extraction / "extractor.json").read_text())
        self.assertEqual(record, {"schema_version": 1, "output_revision": "1" * 64,
                                  "extractor_sha256": dispatch.digest(Path(self.args.extractor)),
                                  "runtime_library_sha256": dispatch.digest(library)})

    def test_extractor_must_declare_output_revision(self):
        for answer in ("", "not-a-revision", "A" * 64):
            Path(self.args.extractor).write_text(f"#!/bin/sh\necho '{answer}'\n")
            with self.assertRaisesRegex(ValueError, "declared no output revision"):
                dispatch.revisions(self.args)
        Path(self.args.extractor).write_text("#!/bin/sh\nexit 2\n")
        with self.assertRaises(dispatch.subprocess.CalledProcessError):
            dispatch.revisions(self.args)

    def test_extractor_change_during_run_fails_closed(self):
        extraction = dispatch.revisions(self.args)[0]

        def command(args, check, **kwargs):
            if "--out" in args:
                self.declare("3" * 64)
            return self.command(args, check, **kwargs)
        with patch.object(dispatch.subprocess, "run", side_effect=command), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(dispatch.dispatch(self.args), 1)
        self.assertFalse((self.session / "ready.json").exists())
        self.assertFalse((self.session / "products" / extraction).exists())

    def test_declared_key_reproduces_production_products(self):
        # Keys from an earlier release. With the declared revision equal to the 0.3.0
        # binary's sha256 the extraction key is unchanged, with or without the library.
        self.assertEqual(dispatch.extraction_revision(LEGACY_EXTRACTOR, PRODUCTION_LIBOPUS),
                         "d3dd764ce58bd58871d8c7a4f36ad2903939d131911580616b897b8832566054")
        self.assertEqual(dispatch.extraction_revision(LEGACY_EXTRACTOR), LEGACY_EXTRACTOR)

    def test_usable_partial_and_failed_upgrade(self):
        self.partial = True
        self.run_worker()
        marker = (self.session / "ready.json").read_text()
        self.assertEqual(json.loads(marker)["extraction_status"], "partial")
        self.args.worker.write_text("new worker")
        def fail(args, check, **kwargs):
            if args[-1] == "--output-revision":
                return REAL_RUN(args, check=check, **kwargs)
            raise OSError("synthetic")
        with patch.object(dispatch.subprocess, "run", side_effect=fail), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(dispatch.dispatch(self.args), 1)
        self.assertEqual((self.session / "ready.json").read_text(), marker)

    def test_demo_claim_skips_busy_and_releases_after_exception(self):
        sessions = self.root / "derived/sessions"
        sessions.mkdir(parents=True)
        with dispatch.demo_claim(sessions, self.sha) as owned:
            self.assertTrue(owned)
            self.assertEqual(self.run_worker(), 0)
            self.assertEqual(self.events, [])
        self.assertEqual(self.run_worker(), 0)
        self.assertEqual(self.events, ["extract", "asr"])
        other = "a" * 64
        with dispatch.demo_claim(sessions, self.sha):
            with dispatch.demo_claim(sessions, other) as independent:
                self.assertTrue(independent)
        try:
            with dispatch.demo_claim(sessions, other):
                raise RuntimeError("synthetic")
        except RuntimeError:
            pass
        with dispatch.demo_claim(sessions, other) as released:
            self.assertTrue(released)

    def test_busy_gpu_defers_before_extraction(self):
        self.args.defer_busy_gpu = True
        with patch.object(dispatch, "gpu_available", return_value=False):
            self.assertEqual(self.run_worker(), 0)
        self.assertEqual(self.events, [])
        self.assertFalse((self.session / "ready.json").exists())

    def test_gpu_admission_is_a_free_memory_floor(self):
        for free, expected in [("22000", True), ("10000", True), ("9000", False)]:
            with patch.object(dispatch.subprocess, "run", return_value=SimpleNamespace(stdout=free + "\n")):
                self.assertEqual(dispatch.gpu_available(), expected)

    def test_scheduling_source_does_not_invalidate_completed_audio(self):
        self.run_worker()
        marker = (self.session / "ready.json").read_bytes()
        with patch.object(dispatch, "__file__", "scheduling-only-change.py"):
            self.run_worker()
        self.assertEqual(self.events, ["extract", "asr"])
        self.assertEqual((self.session / "ready.json").read_bytes(), marker)

    def test_oversized_manifest_reaches_worker_as_ids_and_paths(self):
        source = Path(__file__).resolve().parents[3] / "workers/asr/run.py"
        spec = importlib.util.spec_from_file_location("asr_worker_under_test", source)
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        self.args.aligner = self.root / "aligner"
        self.args.aligner.write_text("aligner")
        seen = {}

        def command(args, check, **kwargs):
            if args[-1] == "--output-revision":
                return REAL_RUN(args, check=check, **kwargs)
            if "--out" in args:
                target = Path(args[args.index("--out") + 1])
                target.mkdir()
                with wave.open(str(target / "one.wav"), "wb") as audio:
                    audio.setnchannels(1)
                    audio.setsampwidth(2)
                    audio.setframerate(16000)
                    audio.writeframes(b"\x01\x00" * 1600)
                # Synthetic native detail pushes the full manifest past the worker's 32 MiB cap.
                dispatch.write_json(target / "manifest.json", {
                    "source": {"sha256": self.sha}, "audio_format": "wav_pcm16", "status": "complete", "mix": {"path": "mix.wav"},
                    "transmissions": [{"id": "t1", "path": "one.wav", "native": "x" * (32 * 1024 * 1024)}]})
                return
            given = Path(args[args.index("--manifest") + 1])
            if "--input" in args:
                seen["aligner"] = given
            else:
                seen["asr"], seen["argv"] = given, args
                seen["document"] = json.loads(given.read_text())
                seen["inputs"] = worker.load_inputs(given)
                with self.assertRaisesRegex(ValueError, "manifest size limit"):
                    worker.load_inputs(given.parent / "manifest.json")
            Path(args[args.index("--output") + 1]).write_text(json.dumps({"transmission_id": "t1", "status": "ok"}) + "\n")

        with patch.object(dispatch.subprocess, "run", side_effect=command), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(dispatch.dispatch(self.args), 0)
        self.assertEqual(seen["document"], {"transmissions": [{"id": "t1", "path": "one.wav"}]})
        self.assertEqual([(i, a.name, d) for i, a, _, d in seen["inputs"]], [("t1", "one.wav", 100)])
        self.assertEqual(seen["asr"].parent, seen["aligner"].parent)
        self.assertEqual(seen["aligner"].name, "manifest.json")
        self.assertFalse(seen["asr"].exists())
        self.assertNotIn("--device", seen["argv"])
        self.assertNotIn("--cpu-threads", seen["argv"])
        self.assertEqual(seen["argv"][seen["argv"].index("--gpu-uuid") + 1], "test")
        ready = json.loads((self.session / "ready.json").read_text())
        self.assertEqual(ready["transmissions"], 1)
        manifest = json.loads((self.session / "manifest.json").read_text())
        self.assertIn("native", manifest["transmissions"][0])

    def test_rejects_escaped_worklist_path(self):
        self.obj["path"] = "../" + self.sha + ".dem"
        dispatch.write_json(self.raw / "index.json", {"schema_version": 1, "objects": [self.obj]})
        with self.assertRaisesRegex(ValueError, "outside archive"):
            self.run_worker()


if __name__ == "__main__":
    unittest.main()
