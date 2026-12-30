from pathlib import Path
import sqlite3, tempfile, subprocess, json, sys
root=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as td:
 dbpath=Path(td)/'synthetic.sqlite';out=Path(td)/'headwords.json'
 db=sqlite3.connect(dbpath)
 db.execute('CREATE TABLE entries(headword TEXT, language_id INTEGER,status TEXT,definition TEXT)')
 db.executescript((root/'migrations/090_headword_index_revision.sql').read_text())
 def rev():return db.execute('SELECT revision FROM headword_index_revision').fetchone()[0]
 initial=rev()
 db.execute("INSERT INTO entries VALUES('secret draft',1,'pending','PRIVATE')")
 assert rev()==initial
 db.execute("INSERT INTO entries VALUES('App',1,'approved','public definition')")
 assert rev()!=initial
 db.execute("INSERT INTO entries VALUES('app',1,'approved','other definition')")
 db.execute("INSERT INTO entries VALUES('âpa',2,'approved','Mara definition')")
 approved=rev()
 db.execute("UPDATE entries SET definition='changed' WHERE headword='App'")
 assert rev()==approved
 db.commit()
 subprocess.run([sys.executable,str(root/'scripts/build-headword-index.py'),str(dbpath),'--output',str(out)],check=True)
 result=json.loads(out.read_text(encoding='utf-8'))
 assert result=={'schema':1,'revision':approved,'en':['App','app'],'mrh':['âpa']}
 db.execute("UPDATE entries SET status='archived' WHERE headword='App'")
 assert rev()!=approved
 db.commit()
 subprocess.run([sys.executable,str(root/'scripts/build-headword-index.py'),str(dbpath),'--output',str(out)],check=True)
 assert json.loads(out.read_text(encoding='utf-8'))['en']==['app']
 db.close()
 print('PASS: public-only projection, duplicate-case preservation, definition change does not invalidate, archive invalidates.')
