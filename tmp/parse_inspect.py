import os, json, base64, pathlib
p=os.path.join(os.environ['TEMP'],'inspect2.json')
j=json.load(open(p,encoding='utf-8-sig'))
print(list(j.keys()))
tr=j.get('transcription',{})
segs=tr.get('segments',[])
print('segments', len(segs))
for s in segs[:10]:
    print(s)
fr=j.get('frames',[])
print('frames',len(fr))
outdir=r'C:\Users\aottw\Documents\Default Project\palmier-windows\tmp\inspect_frames'
pathlib.Path(outdir).mkdir(parents=True,exist_ok=True)
for i,f in enumerate(fr):
    data=f['dataUrl'].split(',',1)[1]
    open(f'{outdir}/frame_{i}.jpg','wb').write(base64.b64decode(data))
    print(f"saved {i} secs={f['seconds']}")
