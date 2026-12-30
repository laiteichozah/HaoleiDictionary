#!/usr/bin/env python3
'''Generate public aggregate/statistics and sitemap assets from verified local snapshots. No database/network access.'''
import argparse,collections,gzip,hashlib,json,pathlib,re,os,tempfile
def write(path,value):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        f.write(json.dumps(value,ensure_ascii=False,separators=(',',':')).encode('utf-8'))
        name=f.name
    os.replace(name,path)
def fold(s):
    return s.translate(str.maketrans('ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'))
def build(directory):
    manifest=json.loads((directory/'snapshot-manifest.json').read_text(encoding='utf-8'))
    raw=(directory/('snapshot-v%d.json.gz'%manifest['version'])).read_bytes()
    assert hashlib.sha256(raw).hexdigest()==manifest['sha256'] and len(raw)==manifest['bytes']
    snapshot=json.loads(gzip.decompress(raw))
    entries=snapshot['entries']
    assert len(entries)==manifest['entries'] and snapshot['version']==manifest['version'] and snapshot['data_updated_at']==manifest['data_updated_at']
    primary=[e['meanings'][0] if e['meanings'] else {} for e in entries]
    pos=collections.Counter(m.get('part_of_speech') for m in primary if m.get('part_of_speech') is not None)
    stats={'total_entries':len(entries),'unique_english':len({e['english_word'] for e in entries}),'unique_mara':len({e['mara_word'] for e in entries if e['mara_word']}),'pos_count':len(pos),'with_definition':sum(bool(m.get('definition')) for m in primary),'with_example':sum(bool(m.get('examples') and m['examples'][0]) for m in primary),'parts_of_speech':[{'part_of_speech':k,'count':v} for k,v in sorted(pos.items(),key=lambda p:(-p[1],p[0]))],'last_updated':snapshot['data_updated_at']}
    write(directory/'public-stats-v1.json',stats)
    # Sitemap is generated exclusively from the separately revision-verified approved headword projection.
    headfile=directory/'headwords-v1.json'
    if not headfile.exists(): return
    heads=json.loads(headfile.read_text(encoding='utf-8'))
    assert heads['schema']==1 and re.fullmatch('[a-f0-9]{32}',heads['revision'])
    meta={'schema':1,'revision':heads['revision'],'languages':{}}
    for lang in ('en','mrh'):
        unique={}
        for word in sorted(heads[lang]):
            assert isinstance(word,str) and word
            unique.setdefault(fold(word),word)
        words=[{'word':unique[key],'lastmod':None} for key in sorted(unique)]
        meta['languages'][lang]={'total':len(words),'first':words[:1]}
        write(directory/f'sitemap-{lang}-v1.json',{'lang':lang,'offset':0,'limit':45000,'total':len(words),'words':words[:45000]})
        # Future large dictionaries require chunk assets, never silent truncation.
        assert len(words)<=45000, 'Sitemap exceeds asset limit; implement chunk assets before publishing'
    write(directory/'public-sitemap-v1.json',meta)
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('directory',type=pathlib.Path)
    build(parser.parse_args().directory)
