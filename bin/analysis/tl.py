import json,sys
f=sys.argv[1]; N=int(sys.argv[2])
ev=[]
for l in open(f):
    try: d=json.loads(l)
    except: continue
    ev.append(d)
boot=max(set(e['boot'] for e in ev), key=lambda b: sum(1 for e in ev if e['boot']==b))
ev=[e for e in ev if e['boot']==boot]; ev.sort(key=lambda e:int(e['ns']))
t0=int(ev[0]['ns'])
for e in ev[:N]:
    extra={k:v for k,v in e.items() if k not in('ts','ns','thread','boot','req','phase')}
    s=json.dumps(extra)[:260]
    print(f"{(int(e['ns'])-t0)/1e6:9.2f}ms req={e['req']:>4} {e['thread']:<16} {e['phase']:<12} {s}")
