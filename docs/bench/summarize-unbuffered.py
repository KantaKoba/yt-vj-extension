# Unbuffered seek-bar seeks only, skipping the first SKIP records
# (throttle warm-up: YouTube switches quality and stalls).
import json,sys,os,statistics as st
SKIP=int(os.environ.get("SKIP","2"))
def med(v):
    v=[x for x in v if x is not None]
    return f"{round(st.median(v))} ({round(min(v))}〜{round(max(v))}, n={len(v)})" if v else "-"
for p in sys.argv[1:]:
    allr=[r for r in json.load(open(p))[SKIP:] if r.get("label")=="bar" and r.get("buffered") is False]
    stalled=[r for r in allr if r.get("set") is not None and r["set"]>=200]
    rows=[r for r in allr if r.get("set") is not None and r["set"]<200 and r.get("unfreeze") is not None]
    print("== ",p," バッファ外",len(allr),"件 / 停止中でシーク待ち",len(stalled),"件 (押下→set 中央値", med([r["set"] for r in stalled]),")")
    print("  解除(押下→):", med([r.get("unfreeze") for r in rows]))
    print("  収束<0.05s(押下→):", med([r.get("conv") for r in rows]))
    print("  取得(set→seeked):", med([r["seeked"]-r["set"] if r.get("seeked") is not None and r.get("set") is not None else None for r in rows]))
    print("  解除−seeked:", med([r["unfreeze"]-r["seeked"] if r.get("seeked") is not None and r.get("unfreeze") is not None else None for r in rows]))
    print("  via:", [r.get("via") for r in rows], "lead:", [r.get("lead") for r in rows])
