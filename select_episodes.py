"""Build the phone catalog from chronological, one-based inclusive ranges."""
import json
import shutil
from pathlib import Path

source = Path('/Applications/英语精听.app/Contents/Resources/assets')
site = Path(__file__).resolve().parent
selection = [('6 Minute English', 6, 15)]
episodes = json.loads((source/'bbc.json').read_bytes())
chosen = []
for series, first, last in selection:
    ordered = sorted((e for e in episodes if e['series'] == series), key=lambda e: e['date'])
    if not 1 <= first <= last <= len(ordered):
        raise ValueError(series)
    chosen.extend(ordered[first-1:last])

files = {path for ep in chosen for path in ep['paths'].values()}
# The additional series is paired with its own locally aligned recordings.
catalog, current = json.loads((site/'library.json').read_bytes())
extras = [ep for ep in current
          if ep['series'] == 'Witness History']
local = {path for ep in extras for path in ep['paths'].values()}
local_size = sum((site/'assets'/path).stat().st_size for path in local)
local_size += sum(f.stat().st_size for f in (site/'assets'/'ielts').glob('*') if f.is_file())
if local_size + sum((source/path).stat().st_size for path in files) > 900_000_000:
    raise ValueError('Selected content exceeds 900 MB')
folder = site/'assets'/'bbc'
folder.mkdir(parents=True, exist_ok=True)
for path in files:
    shutil.copyfile(source/path, site/'assets'/path)
chosen.extend(extras)
files.update(local)
for path in folder.iterdir():
    if path.suffix in {'.mp3','.json'} and path.relative_to(site/'assets').as_posix() not in files:
        path.unlink()
(site/'library.json').write_text(json.dumps([catalog, chosen], indent=2, ensure_ascii=False), encoding='utf8')
