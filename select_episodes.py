"""Build the phone catalog from chronological, one-based inclusive ranges."""
import json
import shutil
from pathlib import Path

source = Path('/Applications/英语精听.app/Contents/Resources/assets')
site = Path(__file__).resolve().parent
selection = [('Real Easy English', 20, 45), ('6 Minute English', 1, 5)]
episodes = json.loads((source/'bbc.json').read_bytes())
chosen = []
for series, first, last in selection:
    ordered = sorted((e for e in episodes if e['series'] == series), key=lambda e: e['date'])
    if not 1 <= first <= last <= len(ordered):
        raise ValueError(series)
    chosen.extend(ordered[first-1:last])

files = {path for ep in chosen for path in ep['paths'].values()}
if sum((source/path).stat().st_size for path in files) > 900_000_000:
    raise ValueError('Selected content exceeds 900 MB')
folder = site/'assets'/'bbc'
folder.mkdir(parents=True, exist_ok=True)
for path in files:
    shutil.copyfile(source/path, site/'assets'/path)
for path in folder.iterdir():
    if path.suffix in {'.mp3','.json'} and str(path.relative_to(site/'assets')) not in files:
        path.unlink()
(site/'library.json').write_text(json.dumps([{'books':[]}, chosen], indent=2, ensure_ascii=False))
