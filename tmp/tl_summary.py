import sys, json
raw=sys.stdin.read().lstrip('\ufeff')
j=json.loads(raw)
print(f"project {j['project']['width']}x{j['project']['height']} fps={j['project']['fps']} totalFrames={j['project']['totalFrames']}")
for t in j['tracks']:
    print(f"track idx={t['index']} id={t['trackId']} type={t['type']} label={t.get('label')} clips={t['clipCount']}")
    for c in t.get('clips',[])[:5]:
        print(f"  clip {c.get('clipId')} media={c.get('mediaRef')} {c.get('startFrame')}-{c.get('endFrame')} type={c.get('type')}")
