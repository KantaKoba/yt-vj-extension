import json,sys,statistics as st
def load(p): return [r for r in json.load(open(p)) if not r.get("incomplete")]
def med(v):
    v=[x for x in v if x is not None]
    return (round(st.median(v)), min(v), max(v), len(v)) if v else None
for p in sys.argv[1:]:
    rows=load(p); print("==",p)
    for lab in ["+1s","-1s","+5s","-5s","bar"]:
        rs=[r for r in rows if r.get("label")==lab]
        if not rs: continue
        vis=[r["unfreeze"] if r.get("mode")=="seek" and r.get("unfreeze") is not None else r.get("conv") for r in rs]
        snap=[(r.get("snapDraw") or 0)+(r.get("snapEnc") or 0) if r.get("snapDraw") is not None else None for r in rs]
        print(f"  {lab:4} n={len(rs)} 正しい画まで(中央,最小,最大)={med(vis)} 撮影={med(snap)} 押下→set={med([r.get('set') for r in rs])} 押下時フレーム表示={med([r.get('snapShown') for r in rs])} 完全収束={med([r.get('conv') for r in rs])} modes={sorted(set(r.get('mode') for r in rs))}")
