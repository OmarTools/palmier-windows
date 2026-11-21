import sys, json, os, base64, pathlib
raw=sys.stdin.read()
# raw may have BOM? strip
raw=raw.lstrip('\ufeff\n\r ')
j=json.loads(raw)
tr=j.get('transcription',{})
print('TRANSCRIPTION_KEYS:', list(tr.keys()) if isinstance(tr, dict) else type(tr))
segs=tr.get('segments',[]) if isinstance(tr, dict) else []
print(f'SEGMENTS {len(segs)}')
for s in segs[:30]:
    print(s)
# save frames if any
fr=j.get('frames',[])
outdir=r'C:\Users\aottw\Documents\Default Project\palmier-windows\tmp\inspect_frames_ar'
pathlib.Path(outdir).mkdir(parents=True,exist_ok=True)
for i,f in enumerate(fr):
    data=f['dataUrl'].split(',',1)[1]
    open(os.path.join(outdir,f'ar_{i}.jpg'),'wb').write(base64.b64decode(data))
    print(f"saved ar {i} secs={f.get('seconds')}")
# save full json sans frames to temp
j2=dict(j)
j2.pop('frames',None)
open(os.path.join(os.environ['TEMP'],'inspect_ar.json'),'w',encoding='utf-8').write(json.dumps(j2,ensure_ascii=False,indent=2))
