import json
from pathlib import Path
from types import SimpleNamespace as NS
import tempfile
import unittest
import wave
import run


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.model = self.root / 'model'
        self.model.mkdir()
        for name in ('model.bin', 'config.json', 'tokenizer.json'):
            (self.model / name).write_bytes(b'fake')
        (self.model / 'receipt.json').write_text(json.dumps({'model_id': 'synthetic', 'revision': 'a'*40,
            'files': {p.name: run.digest(p) for p in self.model.iterdir()}}))
        self.audio = self.root / 'a.wav'
        with wave.open(str(self.audio), 'wb') as wav:
            wav.setparams((1, 2, 16000, 16000, 'NONE', ''))
            wav.writeframes(b'\1\0'*16000)
        self.manifest = self.root / 'manifest.json'
        self.manifest.write_text(json.dumps({'transmissions': [{'id': 'synthetic-1', 'path': 'a.wav'}]}))
        self.args = NS(manifest=self.manifest, output=self.root/'out.jsonl', model_dir=self.model,
            device='cuda', cpu_threads=4, gpu_uuid='GPU-synthetic', language='en', max_audio_seconds=10, max_wall_seconds=10, max_output_mib=1)
        self.loads = 0

    def factory(self, *a, **kw):
        self.loads += 1
        self.assertEqual(kw['device'], 'cuda')
        def transcribe(*a, **kw):
            return iter([NS(text=' synthetic', words=[NS(word=' synthetic',start=0.1,end=0.5,probability=0.8)])]), NS(language='en')
        return NS(transcribe=transcribe)

    def execute(self):
        return run.run(self.args, self.factory, lambda _: None)

    def test_resume_and_configuration_invalidation(self):
        self.assertEqual(self.execute()['processed'], 1)
        self.assertEqual(self.execute()['skipped'], 1)
        self.assertEqual(self.loads, 1)
        self.args.language = 'auto'
        self.assertEqual(self.execute()['processed'], 1)
        self.assertEqual(self.loads, 2)

    def test_one_model_for_multiple_clips(self):
        self.manifest.write_text(json.dumps({"transmissions": [{"id": str(i), "path": "a.wav"} for i in range(2)]}))
        self.assertEqual(self.execute()["processed"], 2)
        self.assertEqual(self.loads, 1)

    def test_partial_tail_recovered_complete_bad_row_rejected(self):
        self.execute()
        with self.args.output.open('ab') as out: out.write(b'{partial')
        self.assertEqual(self.execute()['skipped'], 1)
        with self.args.output.open('ab') as out: out.write(b'{}\n')
        with self.assertRaises(ValueError): self.execute()

    def test_model_digest_and_traversal_rejected(self):
        (self.model/'model.bin').write_bytes(b'changed')
        with self.assertRaises(ValueError): self.execute()
        self.manifest.write_text(json.dumps({'transmissions': [{'id': 'x', 'path': '../escape.wav'}]}))
        with self.assertRaises((ValueError,FileNotFoundError)): run.load_inputs(self.manifest)

    def test_exact_digital_silence_does_not_load_model(self):
        with wave.open(str(self.audio), "wb") as wav:
            wav.setparams((1,2,16000,16000,"NONE","")); wav.writeframes(bytes(32000))
        self.assertEqual(self.execute()["processed"], 1)
        self.assertEqual(self.loads, 0)
        row=json.loads(self.args.output.read_text())
        self.assertTrue(row["digital_silence"])
        self.assertEqual(row["silence_reason"], "all_zero_pcm")
        self.assertEqual(row["words"], [])

    def test_budget_stops_before_loading(self):
        self.args.max_audio_seconds = 0
        self.assertTrue(self.execute()['budget_exhausted'])
        self.assertEqual(self.loads, 0)

    def test_bad_word_timestamps_rejected(self):
        model=NS(transcribe=lambda *a, **kw: (iter([NS(text='x', words=[NS(word='x',start=1,end=0,probability=.5)])]),NS(language='en')))
        with self.assertRaises(ValueError): run.predict(model,self.audio,1000,'en')

    def test_cpu_int8_runs_without_gpu_probe_and_has_distinct_identity(self):
        self.execute()
        gpu_row = json.loads(self.args.output.read_text())
        self.args.device, self.args.gpu_uuid, self.args.cpu_threads = 'cpu', None, 2
        def cpu_factory(*args, **kwargs):
            self.assertEqual((kwargs['device'], kwargs['compute_type'], kwargs['cpu_threads']), ('cpu', 'int8', 2))
            return NS(transcribe=lambda *a, **kw: (iter([NS(text=' test', words=[])]), NS(language='en')))
        def forbidden(_):
            self.fail('CPU mode must not probe a GPU')
        self.assertEqual(run.run(self.args, cpu_factory, forbidden)['processed'], 1)
        cpu_row = json.loads(self.args.output.read_text().splitlines()[-1])
        self.assertNotEqual(cpu_row['config_sha256'], gpu_row['config_sha256'])
        self.assertIsNone(cpu_row['gpu_uuid'])

    def test_cpu_rejects_gpu_uuid_and_cuda_requires_one(self):
        self.args.device = 'cpu'
        with self.assertRaises(ValueError): self.execute()
        self.args.device, self.args.gpu_uuid = 'cuda', None
        with self.assertRaises(ValueError): self.execute()

if __name__ == '__main__': unittest.main()
