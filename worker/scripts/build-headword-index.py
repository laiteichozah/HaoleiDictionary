#!/usr/bin/env python3
"""Build from an explicitly supplied local SQLite database only; never remote.
Use a consistent approved local backup from after the revision migration.
Writes atomic JSON; only headwords and revision are emitted."""
import argparse, json, sqlite3, pathlib, os, tempfile, re
p=argparse.ArgumentParser()
p.add_argument('database',type=pathlib.Path)
p.add_argument('--output',type=pathlib.Path,default=pathlib.Path(__file__).resolve().parents[1]/'static-snapshot'/'headwords-v1.json')
a=p.parse_args()
db=sqlite3.connect(a.database.resolve().as_uri()+'?mode=ro',uri=True)
db.execute('BEGIN')
revision=db.execute('SELECT revision FROM headword_index_revision WHERE id=1').fetchone()[0]
if not re.fullmatch(r'[0-9a-f]{32}',revision):raise SystemExit('Invalid revision')
payload={'schema':1,'revision':revision}
for lang,language_id in [('en',1),('mrh',2)]:
 payload[lang]=[r[0] for r in db.execute("SELECT DISTINCT headword FROM entries WHERE language_id=? AND status='approved' ORDER BY headword",(language_id,)) if r[0]]
db.close()
encoded=json.dumps(payload,ensure_ascii=False,separators=(',',':')).encode()
if len(encoded)>20*1024*1024:raise SystemExit('Index exceeds safe asset size')
a.output.parent.mkdir(parents=True,exist_ok=True)
with tempfile.NamedTemporaryFile(dir=a.output.parent,delete=False) as f:
 f.write(encoded)
 target=f.name
os.replace(target,a.output)
print(f"Index {revision}: {len(payload['en'])} English, {len(payload['mrh'])} Mara, {len(encoded)} bytes")
