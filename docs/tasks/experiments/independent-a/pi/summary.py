import json,statistics,collections
for f in ('matrix','diagnose'):
 rows=collections.defaultdict(list)
 for line in open(f+'.jsonl'):
  r=json.loads(line)
  rows[r['kind'],r['path']].append(r)
 for k,v in rows.items():
  def median(field): return statistics.median([r[field] for r in v if field in r] or [0])
  usage=[sum(u[j] for r in v for u in r['usage']) for j in range(3)]
  print(*k,sum(r['ok'] for r in v),'/',len(v),'first',median('first'),'total',median('total'),'tokens',*usage,'statuses',collections.Counter(s for r in v for s in r['status']))
