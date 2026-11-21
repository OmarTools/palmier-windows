import os, json
p=os.path.join(os.environ['TEMP'],'inspect_ar.json')
data=open(p,'rb').read()
print(data[2000:4000][:1000])
# try decode
j=json.loads(data.decode('utf-8-sig'))
segs=j['transcription']['segments']
for s in segs:
    txt=s[0]
    print('len',len(txt),'codes',[ord(c) for c in txt[:20]])
