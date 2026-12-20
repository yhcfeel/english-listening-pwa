"""Create offline lesson packs from the installed app."""
import json
import shutil
import sys
from pathlib import Path

root = Path('/Applications/英语精听.app/Contents/Resources/assets')
out = Path(sys.argv[1])
out.mkdir(exist_ok=True)
def read(name):
    return json.loads((root/name).read_bytes())
def encode(obj):
    return json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode()

catalog = read('catalog.json')
episodes = read('bbc.json')
groups = {}
for book in catalog['books']:
    for test in book['tests']:
        for item in test['sections']:
            groups.setdefault('IELTS-'+str(book['book']),[]).append(item)
for item in episodes:
    groups.setdefault(item['series']+'-'+item['date'][:4],[]).append(item)
for name,items in groups.items():
    with (out/(name+'.listen')).open('wb') as dest:
        dest.write(b'LISTEN01')
        for item in items:
            paths=item['paths']
            audio=root/paths['audio']
            data=encode(dict(id=item['track'],size=audio.stat().st_size,
                             docs={k:read(v) for k,v in paths.items() if k!='audio'}))
            dest.write(len(data).to_bytes(4,'little'))
            dest.write(data)
            with audio.open('rb') as src:
                shutil.copyfileobj(src,dest)
Path(__file__).with_name('library.json').write_bytes(encode([catalog,episodes]))
