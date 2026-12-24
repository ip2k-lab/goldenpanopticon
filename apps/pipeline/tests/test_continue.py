import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
spec = importlib.util.spec_from_file_location('speech_continue', Path(__file__).resolve().parents[1] / 'continue.py')
controller = importlib.util.module_from_spec(spec)
spec.loader.exec_module(controller)


class FakeKubernetes:
    def __init__(self, jobs=()):
        self.jobs = list(jobs)
        self.created = []
    def request(self, path, body=None):
        if body is not None:
            self.created.append(body)
            return {'metadata': {'name': 'synthetic-job'}}
        if '/cronjobs/' in path:
            return {'spec': {'jobTemplate': {'spec': {'template': {'spec': {'containers': []}}}}}}
        return {'items': self.jobs}


def job(card, done=False):
    return {'spec': {'template': {'metadata': {'labels': {'app': 'tf2-voice-nightly'}},
        'spec': {'nodeSelector': {'hw.lan/gpu': 'RTX-5090'} if card == 'ares' else {}}}},
        'status': {'conditions': [{'type': 'Complete', 'status': 'True'}]} if done else {}}


class ContinueTest(unittest.TestCase):
    def test_empty_queue_creates_nothing(self):
        api = FakeKubernetes()
        self.assertEqual(controller.reconcile(api, 'synthetic', 0)['submitted'], [])
        self.assertEqual(api.created, [])
    def test_empty_main_never_constructs_api_or_submits_gpu_pod(self):
        with patch.object(sys, 'argv', ['continue.py', '--alignment-revision', 'synthetic']), \
             patch.object(controller, 'pending', return_value=0), \
             patch.object(controller, 'Kubernetes') as api:
            controller.main()
            api.assert_not_called()

    def test_runtime_library_passed_to_revision_calculation(self):
        library = Path('/synthetic/libopus.so.0')
        with patch.object(controller.dispatch, 'revisions', return_value=('e', 'a', 'p')) as revisions, \
             patch.object(controller.dispatch, 'objects', return_value=[]):
            self.assertEqual(controller.pending(Path('/synthetic'), 'align', library), 0)
        self.assertEqual(revisions.call_args.args[0].extractor_runtime_library, library)

    def test_cpu_identity_passed_to_revision_calculation(self):
        with patch.object(controller.dispatch, 'revisions', return_value=('e', 'a', 'p')) as revisions, \
             patch.object(controller.dispatch, 'objects', return_value=[]):
            self.assertEqual(controller.pending(Path('/synthetic'), 'align', None, 'cpu', 2), 0)
        self.assertEqual((revisions.call_args.args[0].device, revisions.call_args.args[0].cpu_threads), ('cpu', 2))

    def test_two_cards_only_for_independent_work(self):
        api = FakeKubernetes()
        self.assertEqual(controller.reconcile(api, 'synthetic', 5)['submitted'], ['hera', 'ares'])
        self.assertEqual(len(api.created), 2)
        self.assertEqual(controller.reconcile(FakeKubernetes(), 'synthetic', 1)['submitted'], ['hera'])

    def test_cpu_slot_does_not_claim_gpu_card(self):
        result = controller.reconcile(FakeKubernetes(), 'synthetic', 1, False, 'cpu')
        self.assertEqual(result['submitted'], ['cpu'])
        self.assertEqual(result['active_cards'], [])
    def test_running_or_pending_batches_not_duplicated(self):
        api = FakeKubernetes([job('ares')])
        self.assertEqual(controller.reconcile(api, 'synthetic', 1)['submitted'], [])
        self.assertEqual(controller.reconcile(api, 'synthetic', 2)['submitted'], ['hera'])
    def test_finished_batches_resume_only_with_backlog(self):
        api = FakeKubernetes([job('hera', True), job('ares', True)])
        self.assertEqual(controller.reconcile(api, 'synthetic', 7)['submitted'], ['hera', 'ares'])
        self.assertEqual(controller.reconcile(FakeKubernetes(), 'synthetic', 7, False)['submitted'], ['hera'])
