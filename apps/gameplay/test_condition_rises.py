import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import condition_rises as conditions
import dispatch

class Conditions(unittest.TestCase):
    def fixture(self):
        return {'schema_version':2,'source':{'sha256':'a'*64,'parser_revision':'b'*64,'generation':5,'condition_policy_sha256':conditions.POLICY,'ordering':conditions.ORDERING,'completeness':'complete','last_certain_tick':None},'events':[],'event_order':[],'condition_summary':{}}
    def test_opt_in_mode_is_part_of_runtime_cache_key(self):
        with tempfile.TemporaryDirectory() as d:
            ledger=Path(d)/'ledger.json';ledger.write_text('{"generation":5}')
            obj={'sha256':'a'*64};data=self.fixture()
            self.assertTrue(conditions.is_current(data,obj,'b'*64,True,ledger))
            self.assertFalse(conditions.is_current(data,obj,'b'*64,False,ledger))
            data['schema_version']=1
            self.assertTrue(conditions.is_current(data,obj,'b'*64,False,ledger))
            self.assertFalse(conditions.is_current(data,obj,'b'*64,True,ledger))
    def test_capability_and_provenance_fail_closed(self):
        with patch('condition_rises.subprocess.run') as run:
            run.return_value.stdout='old runtime help'
            with self.assertRaises(ValueError):conditions.require_capability(Path('synthetic'))
        for field,value in [('condition_policy_sha256','unknown'),('ordering','guessed'),('parser_revision','other')]:
            data=self.fixture();data['source'][field]=value
            with self.assertRaises(ValueError):conditions.validate(data,{'sha256':'a'*64},'b'*64)
    def test_finality_and_stale_outputs(self):
        with tempfile.TemporaryDirectory() as d:
            ledger=Path(d)/'ledger.json'; ledger.write_text('{"generation":5}')
            obj={'sha256':'a'*64}
            for completeness,tick,valid in [('complete',None,True),('truncated',0,True),('truncated',42,True),('complete',42,False),('truncated',None,False),('truncated',True,False),('truncated',-1,False),('truncated',2**32,False),('unknown',None,False)]:
                data=self.fixture();data['source'].update(completeness=completeness,last_certain_tick=tick)
                self.assertEqual(conditions.is_current(data,obj,'b'*64,True,ledger),valid)
            data=self.fixture();del data['source']['last_certain_tick']
            self.assertFalse(conditions.is_current(data,obj,'b'*64,True,ledger))
            del data['source']['completeness']
            self.assertFalse(conditions.is_current(data,obj,'b'*64,True,ledger))

    def test_inconsistent_ledger_fails_closed(self):
        with tempfile.TemporaryDirectory() as d:
            ledger=Path(d)/'ledger.json'; ledger.write_text('{"generation":4}')
            data=self.fixture()
            with self.assertRaisesRegex(ValueError, 'ledger mismatch'):
                conditions.is_current(data,{'sha256':'a'*64},'b'*64,True,ledger)
            del data['source']['completeness']
            with self.assertRaisesRegex(ValueError, 'ledger mismatch'):
                conditions.is_current(data,{'sha256':'a'*64},'b'*64,True,ledger)

    def test_rejected_candidate_preserves_old_output_and_ledger(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);source=root/'synthetic.dem';source.write_bytes(b'example')
            output=root/'session/gameplay.json';output.parent.mkdir();output.write_text('{"source":{"sha256":"old"}}')
            ledger=root/'ledger.json';ledger.write_text('{"generation":5}')
            obj={'sha256':'a'*64,'bytes':7}
            def producer(args,**kwargs):
                if '--help'in args:
                    return type('Help',(),{'stdout':'--include-condition-rises --allow-truncated'})()
                Path(args[args.index('--output')+1]).write_text(json.dumps({'schema_version':1,'source':{'sha256':'a'*64,'parser_revision':'b'*64}}))
            with patch('subprocess.run',side_effect=producer):
                with self.assertRaises(ValueError):dispatch.process(root/'binary','b'*64,obj,source,output.parent,10,ledger,include_conditions=True)
            self.assertEqual(output.read_text(),'{"source":{"sha256":"old"}}')
            self.assertEqual(json.loads(ledger.read_text())['generation'],5)
            self.assertFalse((output.parent/'.gameplay.json.staging').exists())

if __name__=='__main__':unittest.main()
