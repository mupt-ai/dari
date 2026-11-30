import json, sys, statistics as st

for path in sys.argv[1:]:
    rows = [json.loads(l) for l in open(path)]
    out = {}
    for kind in ("cold_ttft", "cold_greedy", "warm_greedy", "warm_t1"):
        r = [x for x in rows if x["kind"] == kind]
        if not r:
            continue
        if kind == "cold_ttft":
            out["prefill"] = st.median(x["prefill_tps"] for x in r)
        else:
            out[kind] = st.median(x["decode_tps"] for x in r)
        if kind == "warm_greedy":
            out["warm_ttft"] = st.median(x["ttft_s"] for x in r)
    print(path.split("/")[-1], json.dumps(out))
