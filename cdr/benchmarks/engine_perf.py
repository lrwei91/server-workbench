"""Local synthetic end-to-end benchmark; pass a staged baseline cdr directory to --engine."""
import argparse
import hashlib
import json
import os
import platform
import statistics
import sys
import tempfile
import time
from pathlib import Path

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--engine', type=Path, default=Path(__file__).resolve().parents[1])
    ap.add_argument('--rows', type=int, default=99000)
    ap.add_argument('--copies', type=int, default=1000)
    a=ap.parse_args()
    if not (500 <= a.rows and 1 <= a.copies <= 10000 and a.rows+a.copies <= 100000):
        ap.error('require 500..99000 source records and <=100000 final records')
    with tempfile.TemporaryDirectory(prefix='synthetic-cdr-') as td:
        root=Path(td).resolve();src=root/'in';src.mkdir()
        for name,path in [('SOURCE_DIR',src),('OUTPUT_DIR',root/'out'),('LOG_DIR',root/'log')]:
            os.environ['CDR_'+name]=str(path)
        sys.path.insert(0,str(a.engine.resolve()))
        import engine as e
        assert e.SOURCE_DIR == src and e.OUTPUT_DIR == root/'out'
        f=src/'synthetic_0001.json'
        with f.open('w',encoding='utf-8') as out:
            for i in range(a.rows):
                oid=f'280101000000{i:08d}'
                rec={'SOURCE_TYPE_ID':12,'CDR_KEY':f'0_0_280101000000_{i}_{i}_00','COLLECT_CDR_ID':i+1,
                    'ORG_CDR_ID':oid,'REC_SEQ':i,'CJ_START_TIME':'20280101000000','CJ_END_TIME':'20280101000010',
                    'TAG':'batch-alpha' if i%2 else 'batch-beta','AMOUNT':i%13,'NOTE':'SYNTHETIC'}
                out.write(json.dumps(rec,separators=(',',':'))+'\n')
            out.write(json.dumps({'TICKET_COUNT':a.rows})+'\n')
        timings={}
        def timed(name,fn,n=1):
            vals=[]
            for _ in range(n):
                start=time.perf_counter_ns();v=fn();vals.append((time.perf_counter_ns()-start)/1e6)
            timings[name]=round(statistics.median(vals),4)
            return v
        assert timed('load',lambda:e.load_file(f.name))['total_records']==a.rows
        target=a.rows-2; unique=[{'field':'CDR_KEY','op':'eq','value':f'0_0_280101000000_{target}_{target}_00'}]
        tag=[{'field':'TAG','op':'contains','value':'alpha'}]
        assert timed('unique_first',lambda:e.get_records(filters=unique))['records'][0]['idx']==target
        assert timed('filter_first',lambda:e.get_records(filters=tag))['total']==a.rows//2
        for p in (2,3,4):
            assert timed('filter_page_'+str(p),lambda:e.get_records(page=p,filters=tag))['total']==a.rows//2
        assert timed('edit_one',lambda:e.update_record(target,{'NOTE':'TEST'}))['ok']
        assert timed('undo_one',e.undo)['reverted']==1
        changes={'AMOUNT':'99','NO_SUCH_FIELD':'SYNT'}
        preview=timed('bulk_preview',lambda:e.batch_update(tag,changes,True))
        assert preview['matched']==preview['skipped_count']==a.rows//2 and preview['applied']==0
        changed=timed('bulk_edit',lambda:e.batch_update(tag,changes,False))
        assert changed['applied']==changed['skipped_count']==a.rows//2
        assert timed('bulk_undo',e.undo)['reverted']==a.rows//2
        assert timed('generate_dense',lambda:e.batch_generate([0],a.copies))['generated']==a.copies
        ex=timed('export_verify',lambda:e.export(filename='synthetic_0002.json'))
        assert ex['record_count']==a.rows+a.copies and ex['validations']['ok']
        digest=hashlib.sha256(Path(ex['exported_path']).read_bytes()).hexdigest()
        assert timed('undo_generate',e.undo)['reverted']==a.copies
        rss=None
        try:
            import resource
            raw=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            rss=round(raw/(1024**2 if sys.platform=='darwin' else 1024),2)
        except ImportError:
            pass
        print(json.dumps({'rows':a.rows,'generated':a.copies,'sha256':digest,'ms':timings,
              'peak_rss_mib':rss,'python':platform.python_version(),'platform':platform.system()},sort_keys=True))
if __name__=='__main__':
    main()
