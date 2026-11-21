import sys, json, os, base64, pathlib
raw=sys.stdin.read().lstrip('\ufeff')
#print(raw[:500])
try:
    j=json.loads(raw)
except Exception as e:
    print('PARSE FAIL', e)
    print(raw[:2000])
    sys.exit(1)
print(list(j.keys()))
frames=j.get('frames',[])
print(f'frames {len(frames)}')
outdir=r'C:\Users\aottw\Documents\Default Project\palmier-windows\tmp\timeline_frames'
pathlib.Path(outdir).mkdir(parents=True,exist_ok=True)
for i,f in enumerate(frames):
    du=f.get('dataUrl','')
    if ',' in du:
        open(os.path.join(outdir,f'tl_{f.get("frame",i)}.jpg'),'wb').write(base64.b64decode(du.split(',',1)[1]))
        print(f"saved tl frame {f.get('frame')}")
print(json.dumps({k:v for k,v in j.items() if k!='frames'},ensure_ascii=False,indent=2)[:2000])
