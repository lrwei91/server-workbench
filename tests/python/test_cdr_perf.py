"""Regression fixtures for index equivalence, transactional edits & synthetic generated data only."""
import base64
import json
from pathlib import Path
import random
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'cdr'))
import engine as e


def eq(field, value):
    return [{"field": field, "op": "eq", "value": value}]


class CdrPerfRegression(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.paths = patch.multiple(e, SOURCE_DIR=self.root, OUTPUT_DIR=self.root/'out', LOG_DIR=self.root/'logs')
        self.paths.start()
        self.addCleanup(self.paths.stop)
        e._session.reset()
        self.addCleanup(e._session.reset)

    def load(self, rows):
        (self.root/'sim.json').write_text('\n'.join(json.dumps(r) for r in rows) + '\n', encoding='utf-8')
        return e.load_file('sim.json')

    def assert_matches_original_predicate(self, field, values):
        for val in values:
            f = eq(field, val)
            expected = [i for i,r in enumerate(e._session.records) if e._match(r,f[0])]
            self.assertEqual(expected,[r["idx"] for r in e.get_records(filters=f)["records"]],msg=repr(val))

    def test_unique_indexes_follow_duplicate_edits_rollback_and_undo(self):
        self.load([dict(CDR_KEY=k, AMOUNT=i) for i,k in enumerate(['A','A','B'])])
        with patch.object(e, '_rebuild_indexes', side_effect=AssertionError("unneeded complete rebuild")):
            self.assertTrue(e.update_record(0, {'CDR_KEY':'C'})['ok'])
            self.assertEqual(e.get_records(filters=eq('CDR_KEY','A'))['total'], 1)
            self.assertFalse(e.update_record(1, {'CDR_KEY':'D','MISSING':'x'})['ok'])
            self.assertEqual(e.get_records(filters=eq('CDR_KEY','D'))['total'], 0)
            self.assertFalse(e.update_record(2, {'CDR_KEY':'C'})['ok'])
            self.assertEqual(e.undo()['reverted'],1)
            self.assert_matches_original_predicate('CDR_KEY',['A','B','C','D',None])

    def test_numeric_precision_mixed_types_empty_and_nested_values_fall_back(self):
        cases=([None,3,5], ['3','03','','abc'], [3,'3',[],{},None,True,False], [2**53+1,2**53,2**53-1])
        for sample in cases:
            self.load([{'COLLECT_CDR_ID':v} for v in sample]+[{}])
            self.assert_matches_original_predicate('COLLECT_CDR_ID',
                [3,'03',3.0,[],{},True,False,None,'',2**53+1,str(2**53+1),2**53-1])

    def test_cache_revision_and_business_scope(self):
        self.load([{'SOURCE_TYPE_ID':i%2,'TAG':'old'} for i in range(16)])
        f=eq('TAG','old')
        self.assertEqual(e.get_records(page_size=1,filters=f,biz_type='1')['total'],8)
        with patch.object(e,'_matches',side_effect=AssertionError('rescanned the same page predicate')):
            self.assertEqual(e.get_records(page=4,page_size=1,filters=f,biz_type=1)['records'][0]['idx'],7)
        e.batch_update(eq('SOURCE_TYPE_ID',1),{'TAG':'new'},False)
        self.assertEqual(e.get_records(filters=f,biz_type=1)['total'],0)
        e.undo();self.assertEqual(e.get_records(filters=f,biz_type=1)['total'],8)
        self.load([{'SOURCE_TYPE_ID':1,'TAG':'new'}])
        self.assertEqual(e.get_records(filters=f,biz_type=1)['total'],0)

    def test_preview_caps_dont_lose_totals_or_partial_undo(self):
        rows=[{'MATCH':1,'VAL':i%7} for i in range(540)]
        self.load(rows)
        with patch.multiple(e,MAX_PREVIEW=3,UNDO_MAX_CHANGES=3):
            change={'VAL':'33','MISSING':'x'}
            preview=e.batch_update(eq('MATCH',1),change,True)
            self.assertEqual((len(preview['preview']),len(preview['skipped']),preview['skipped_count']),(3,3,540))
            applied=e.batch_update(eq('MATCH',1),change,False)
            self.assertEqual(applied['applied'],540)
            self.assertEqual(e.undo()['reverted'],540)
            self.assertEqual(e._session.records,rows)

    def test_overflow_with_incompressible_old_values_is_atomic(self):
        rng=random.Random(41)
        rows=[{'MATCH':1,'VAL':base64.b64encode(rng.randbytes(1900)).decode()} for _ in range(25)]
        self.load(rows)
        with patch.object(e,'UNDO_MAX_CHANGES',2):
            before=e.get_session()
            with self.assertRaisesRegex(ValueError,'完整撤销'):
                e.batch_update(eq('MATCH',1),{'VAL':'new'},False)
            self.assertEqual(e.get_session(),before)
            self.assertEqual(e._session.records,rows)

    def test_dense_id_gaps_rollback_transform_and_deepcopy(self):
        ids=['28010100000000000000','28010100000000000002','28010100000000000003']
        self.load([{'SOURCE_TYPE_ID':12,'ORG_CDR_ID':v,'COLLECT_CDR_ID':i,'REC_SEQ':i,'META':{'x':[1]}} for i,v in enumerate(ids)])
        used=set(e._session._org_used);counters=(e._session._next_collect,e._session._next_rec_seq,e._session._next_seq5)
        with self.assertRaisesRegex(ValueError,'重复'):
            e.batch_generate([0],3,transforms=[{'field':'ORG_CDR_ID','mode':'set','params':{'value':ids[0]}}])
        self.assertEqual((e._session._next_collect,e._session._next_rec_seq,e._session._next_seq5),counters)
        self.assertEqual(e._session._org_used,used)
        e.batch_generate([0],3)
        self.assertEqual([r['ORG_CDR_ID'][-2:] for r in e._session.records[-3:]],['01','04','05'])
        self.assertIsNot(e._session.records[-1]['META']['x'],e._session.records[0]['META']['x'])
        e.undo();self.assertEqual(e._session._org_used,used)
        e.batch_generate([0],3)
        self.assertEqual([r['ORG_CDR_ID'][-2:] for r in e._session.records[-3:]],['01','04','05'])

    def test_sparse_schema_and_new_source_type_are_recomputed(self):
        rows=[dict(SOURCE_TYPE_ID=1,TAG=i, **({'SPARSE':'x'} if i<3 else {})) for i in range(5)]
        self.load(rows)
        self.assertNotIn('SPARSE',e._session.schema_by_type[1]['common'])
        e.batch_generate([0],5);self.assertIn('SPARSE',e._session.schema_by_type[1]['common'])
        e.undo();self.assertNotIn('SPARSE',e._session.schema_by_type[1]['common'])
        e.batch_generate([0],1,transforms=[{'field':'SOURCE_TYPE_ID','mode':'set','params':{'value':9}}])
        self.assertEqual(e._session.biz_counts,{1:5,9:1})
        e.undo();self.assertEqual(e._session.biz_counts,{1:5})

    def test_export_is_still_verified_and_bad_source_leaves_good_session(self):
        self.load([{'SOURCE_TYPE_ID':1,'CJ_START_TIME':'20280101000000'}])
        self.assertTrue(e.export(filename='syn_1.json')['validations']['ok'])
        with self.assertRaisesRegex(ValueError,'第 1 行'):
            self.load([{'SOURCE_TYPE_ID':[]}])
        self.assertEqual(e._session.records,[{'SOURCE_TYPE_ID':1,'CJ_START_TIME':'20280101000000'}])
        e._session.records[0]['CJ_START_TIME']='20280230000000'
        with self.assertRaisesRegex(ValueError,'时间字段'):
            e.export(filename='syn_1.json')
        self.assertIn('20280101000000',(self.root/'out/syn_1.json').read_text())
