import json,glob,os
HITS={'2026-12-07T15-04-22-554Z-smoke-gate-readylog/trial-01','2026-12-07T16-47-14-324Z-inplace-c1000-comp20/trial-03'}
out=[]
for f in sorted(glob.glob('*/trial-*-events.ndjson')):
    if os.path.getsize(f)>200e6: continue
    ev=[]
    for l in open(f):
        try: ev.append(json.loads(l))
        except: pass
    boots=[e['boot'] for e in ev if e.get('phase')=='start.enter' and str(e.get('startNumber'))=='1']
    if not boots: continue
    b=boots[-1]; ev=sorted([e for e in ev if e['boot']==b], key=lambda e:int(e['ns']))
    s1=next(e for e in ev if e.get('phase')=='start.enter' and str(e.get('startNumber'))=='1'); t=int(s1['ns'])
    def cnt(ph,a,bb): return sum(1 for e in ev if e['phase']==ph and t+a*1e6<int(e['ns'])<=t+bb*1e6)
    # pc.exit before s1 by the same request? (time between its own pc.exit and start.enter)
    own=next((int(e['ns']) for e in reversed(ev) if e['phase']=='pc.exit' and e['req']==s1['req'] and int(e['ns'])<=t),None)
    key=f.replace('-events.ndjson','')
    comp=json.load(open(os.path.dirname(f)+'/config.json')).get('env',{}) if os.path.exists(os.path.dirname(f)+'/config.json') else {}
    out.append((key in HITS, key, cnt('pc.exit',0,10), cnt('pc.exit',0,40), cnt('pc.enter',0,40), cnt('pc.exit',-10,0), (t-own)/1e6 if own else -1))
print("hit trial exits(0-10ms) exits(0-40ms) enters(0-40ms) exits(-10-0ms) ownPcExit->start(ms)")
import statistics as st
for col,name in [(2,'exit0-10'),(3,'exit0-40'),(4,'enter0-40'),(5,'exit-10-0'),(6,'own->start')]:
    vals=sorted(r[col] for r in out if not r[0]); hv=[r[col] for r in out if r[0]]
    rank=[sum(1 for v in vals if v>=h)/len(vals) for h in hv]
    print(f"{name:<11} clean median={st.median(vals):.1f} p90={vals[int(.9*len(vals))]:.1f} max={max(vals):.1f} | hits={hv} frac_clean>=hit={['%.2f'%x for x in rank]}")
print(len(out))
