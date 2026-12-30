import sys,subprocess,time,statistics,json,os
platform,loader,bun=sys.argv[1:]
def bench(cmd):
 times=[]
 for _ in range(11):
  start=time.perf_counter()
  result=subprocess.check_output([*([loader] if loader!='-' else []),*cmd],timeout=10)
  times.append(round((time.perf_counter()-start)*1000,2))
  assert json.loads(result)==dict(answer='ok',calls=2,tools=1)
 print(cmd[-1],times,'median after first',statistics.median(times[1:]))
bench([bun,'probe.mjs'])
bench(['./'+platform+'-probe'])
for name in ['probe','empty']:
 print(name,os.stat(platform+'-'+name).st_size)
