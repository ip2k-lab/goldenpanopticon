import unittest
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from postgres_diagnostics import records


class DiagnosticsTest(unittest.TestCase):
    def test_lifecycle_and_ddl_without_sql_parameters_or_messages(self):
        prefix = '2026-11-19 00:00:00.123 UTC [123] db=combat_details_123 app=tf2_api_tests '
        lines = [prefix + 'FATAL:  terminating connection due to administrator command',
                 prefix + 'ERROR:  password secret, private-user-input',
                 prefix + 'STATEMENT:  SELECT secret FROM private',
                 prefix + 'DETAIL:  parameters: $1 = private',
                 prefix + 'LOG:  statement: INSERT INTO private VALUES (secret)',
                 prefix + 'LOG:  statement: DROP DATABASE IF EXISTS gameplay_hydration_123 WITH(FORCE)']
        result = list(records(lines))
        self.assertEqual([r['event'] for r in result], ['administrator_termination', 'database_error', 'drop_database'])
        self.assertEqual(result[-1]['target_db'], 'gameplay_hydration_123')
        self.assertNotIn('secret', str(result))
        self.assertNotIn('private', str(result))

    def test_unknown_context_and_multiline_sql_are_not_emitted(self):
        result = list(records(['2026-11-19 00:00:00.123 UTC [1] db= app=user input ERROR:  private statement',
                               '2026-11-19 00:00:00.124 UTC [1] db= app= LOG:  database system is ready to accept connections']))
        self.assertEqual(result[0]['db'], 'unavailable')
        self.assertEqual(result[0]['app'], 'unavailable')
        self.assertEqual(result[1]['event'], 'ready')
        self.assertNotIn('private statement', str(result))

    def test_cli_bounded_tail_and_cluster_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'PG_VERSION').write_text('16\n')
            (root / 'postmaster.pid').write_text('321\nprivate filesystem location\n')
            log = root / 'server.log'
            log.write_text(''.join(f'2026-11-19 00:00:00.123 UTC [{i}] db=publisher app=tf2_api_tests ERROR:  secret parameter\n' for i in range(250)))
            result = subprocess.check_output([sys.executable, str(Path(__file__).with_name('postgres_diagnostics.py')), str(root), str(log)], text=True)
        rows = [json.loads(line) for line in result.splitlines()]
        self.assertEqual(len(rows), 201)
        self.assertEqual(rows[0]['postmaster_pid'], 321)
        self.assertEqual(rows[1]['pid'], 50)
        self.assertNotIn('secret', result)
        self.assertNotIn('filesystem', result)

    def test_empty_pid_does_not_suppress_available_log(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'postmaster.pid').write_text('')
            log = root / 'server.log'
            log.write_text('2026-11-19 00:00:00.123 UTC [7] db=publisher app=tf2_api_tests FATAL:  terminating connection due to administrator command\n')
            result = subprocess.check_output([sys.executable, str(Path(__file__).with_name('postgres_diagnostics.py')), str(root), str(log)], text=True)
        rows = [json.loads(line) for line in result.splitlines()]
        self.assertIsNone(rows[0]['postmaster_pid'])
        self.assertEqual(rows[1]['event'], 'administrator_termination')


if __name__ == '__main__':
    unittest.main()
