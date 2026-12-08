import json,sys,glob,os,statistics as st
HITS={'2026-12-07T15-04-22-554Z-smoke-gate-readylog/trial-01','2026-12-07T16-47-14-324Z-inplace-c1000-comp20/trial-03'}
rows=[]
for f in sorted(glob.glob('*/trial-*-events.ndjson')):
    if os.path.getsize(f)>200e6: continue
    ev=[]
    for l in open(f):
        try: ev.append(json.loads(l))
        except: pass
    if not ev: continue
    # new boot = boot that has start.enter with startNumber 1
    boots=[e['boot'] for e in ev if e.get('phase')=='start.enter' and str(e.get('startNumber'))=='1']
    if not boots: continue
    b=boots[-1]
    ev=sorted([e for e in ev if e['boot']==b], key=lambda e:int(e['ns']))
    t0=int(ev[0]['ns'])
    T=lambda e:(int(e['ns'])-t0)/1e6
    s1=next(e for e in ev if e.get('phase')=='start.enter' and str(e.get('startNumber'))=='1')
    end=next((e for e in ev if e.get('phase') in('start.exit','start.fail') and e['req']==s1['req'] and int(e['ns'])>int(s1['ns'])),None)
    if end is None:
        end=next((e for e in ev if e.get('phase')=='error' and e['req']==s1['req'] and int(e['ns'])>int(s1['ns'])),None)
    inside=set()
    for e in ev:
        if int(e['ns'])>=int(s1['ns']): break
        if e['phase']=='pc.enter': inside.add(e['req'])
        if e['phase']=='pc.exit': inside.discard(e['req'])
    pcs=[e for e in ev if e['phase'] in('pc.enter','pc.exit')]
    capped=len([e for e in ev if e['phase']=='pc.enter'])>=200
    during=0
    if end:
        during=sum(1 for e in ev if e['phase']=='pc.exit' and int(s1['ns'])<int(e['ns'])<int(end['ns']))
        duringEnter=sum(1 for e in ev if e['phase']=='pc.enter' and int(s1['ns'])<int(e['ns'])<int(end['ns']))
    else: duringEnter=0
    req1exit=next((T(e) for e in ev if e['phase']=='pc.exit' and e['req']=='1'),None)
    key=f.replace('-events.ndjson','')
    rows.append(dict(trial=key, hit=key in HITS, s1req=s1['req'], t_req1exit=req1exit, t_s1=T(s1), gap=T(s1)-(req1exit or 0),
        inflight=len(inside), durEnter=duringEnter, durExit=during, dur=(T(end)-T(s1)) if end else None, outcome=end['phase'] if end else None))
print(f"{'trial':<62} hit s1req  req1exit  s1@ms   gap  inflight enter/exit-during  dur   outcome")
for r in rows:
    print(f"{r['trial'][:62]:<62} {'HIT' if r['hit'] else '   '} {r['s1req']:>5} {r['t_req1exit'] or -1:8.1f} {r['t_s1']:7.1f} {r['gap']:6.1f} {r['inflight']:6d} {r['durEnter']:6d}/{r['durExit']:<6d} {r['dur'] if r['dur'] is not None else -1:7.1f} {r['outcome']}")
