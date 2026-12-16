"""Private 5-account WeRSS observation. No access to the production DB or its API keys."""
import base64
import csv
import html
import json
import os
import re
import threading
import time
import unicodedata
from datetime import datetime, timezone, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import request, parse, error

HOME = Path(__file__).parent
ACCOUNTS = json.loads((HOME/'accounts.json').read_text())
STATE = HOME/'state'
PAID = HOME/'reference/paid'
SPAN = 14*86400
HOST = '127.0.0.1:18948'
BASE = 'http://rss:8001'
API = '/api/v1/wx'
token = None
lock = threading.RLock()
phase = '等待扫码'
qr_at = 0
start = 0
now = lambda: int(time.time())

def stamp(t):
    return datetime.fromtimestamp(t,timezone(timedelta(hours=8))).strftime('%m-%d %H:%M') if t else '—'

def atomic(name, data):
    path = STATE/name
    tmp = path.with_suffix('.writing')
    tmp.write_text(data)
    tmp.replace(path)

def norm(s):
    return ''.join(unicodedata.normalize('NFKC',s).split())

def identity(url):
    u = parse.urlsplit(html.unescape(url))
    if u.hostname != 'mp.weixin.qq.com':
        return ''
    q = parse.parse_qs(u.query)
    return key(*(q.get(k,[''])[0] for k in ('__biz','mid','idx')))

def key(b,m,i):
    return f'{b}/{m}/{i}' if b and str(m).isdigit() and str(i).isdigit() else ''

def feed_id(biz):
    return 'MP_WXS_'+base64.b64decode(biz,validate=True).decode('ascii')

def api(path, payload=None, refresh=False):
    global token
    if not token:
        form = parse.urlencode({'username':'trial','password':(HOME/'password').read_text().strip()}).encode()
        with request.urlopen(BASE+API+'/auth/login',form,timeout=10) as r:
            token = json.load(r)['data']['access_token']
    req = request.Request(BASE+API+path, headers={'Authorization':'Bearer '+token})
    if payload is not None:
        req.data=json.dumps(payload).encode()
        req.add_header('Content-Type','application/json')
    try:
        with request.urlopen(req,timeout=210 if path.startswith('/mps/update/') else 20) as r:
            result=json.load(r)
    except error.HTTPError as exc:
        if exc.code==401 and not refresh:
            token=None
            return api(path,payload,True)
        raise
    if result.get('code')!=0:
        raise RuntimeError('RSS request failed')
    return result['data']

def capture(sid,biz,items,at):
    with (STATE/(sid+'.jsonl')).open('a') as out:
        for a in items:
            if a.get('mp_id')!=feed_id(biz) or not a.get('title'):
                continue
            pub=int(a.get('publish_time') or a.get('create_time') or 0)
            if not pub or pub < at-2*86400:
                continue
            ref=identity(a.get('url') or '')
            out.write(json.dumps([at,pub,a['title'],ref],ensure_ascii=False)+'\n')

def matches(paid, free):
    exact,possible={},{}
    for at,ts,title,k in free:
        if k:
            exact[k]=min(at,exact.get(k,at))
        possible.setdefault(norm(title),[]).append((ts,at,k))
    result=[]
    # A title/time candidate is useful for short links but cannot prove identity.
    for k,(seen,ts,title) in paid.items():
        hit=exact.get(k)
        if hit:
            status='按时' if hit<=seen else '晚到'
        else:
            candidates=[t for pub,t,ref in possible.get(norm(title),[]) if abs(pub-ts)<=300 and (not ref or k.startswith('?'))]
            status='待核实' if candidates else '未见'
            hit=min(candidates,default=None)
        result.append([title,ts,seen,hit,status,k])
    return result

def report(begin,end):
    refs={sid:{} for sid,_,_ in ACCOUNTS}
    if PAID.exists():
        with PAID.open() as stream:
            for line in stream:
                sid,at,ts,title,b,m,i,appmsg,pos=json.loads(line)
                if not (sid in refs and begin<=ts<=at<=end and title):
                    continue
                rid=key(b,m,i) or f'?{appmsg}/{pos}/{ts}/{title}'
                if rid not in refs[sid] or at<refs[sid][rid][0]:
                    refs[sid][rid]=(at,ts,title)
    stats=[]
    with (STATE/'pending.csv').open('w',encoding='utf-8-sig',newline='') as out:
        w=csv.writer(out)
        w.writerow(['公众号','标题','发文时间','原查新首次见到','免费首次见到','结论','微信标识或候选键','相差秒数'])
        for sid,name,_ in ACCOUNTS:
            path=STATE/(sid+'.jsonl')
            free=[]
            if path.exists():
                for line in path.read_text().splitlines():
                    if line:
                        row=json.loads(line)
                        if begin<=row[0]<=end:
                            free.append(row)
            rows=matches(refs[sid],free)
            counts=[sum(r[4]==v for r in rows) for v in ['按时','晚到','未见','待核实']]
            stats.append([name,len(rows),*counts])
            for title,ts,at,hit,status,k in rows:
                if title.lstrip().startswith(('=','+','-','@')):
                    title="'"+title
                w.writerow([name,title,stamp(ts),stamp(at),stamp(hit),status,k,hit-at if hit else ''])
    (STATE/'pending.csv').replace(STATE/'result.csv')
    atomic('summary.json',json.dumps(stats,ensure_ascii=False))
    return stats

def read_list(sid,biz):
    import xml.etree.ElementTree as ET
    fid=feed_id(biz)
    with request.urlopen(BASE+'/rss/'+fid+'?limit=60&is_update=true',timeout=30) as res:
        xml=ET.fromstring(res.read(3_000_000))
    links={html.unescape(e.text or '') for e in xml.findall('.//item/link')}
    items=api('/articles?limit=60&mp_id='+fid)['list']
    shown=[a for a in items if html.unescape(a.get('url') or '') in links]
    if not shown:
        raise ValueError('no RSS items')
    capture(sid,biz,shown,now())
    return len(shown)

def observe():
    global start,phase,qr_at
    prog=STATE/'progress.json'
    p=json.loads(prog.read_text()) if prog.exists() else {}
    start=int((STATE/'started').read_text()) if (STATE/'started').exists() else 0
    last_report=0
    while True:
        try:
            t=now()
            if start and t>=start+SPAN:
                phase='已结束，等待最后一轮回执'
                if PAID.exists() and PAID.stat().st_mtime>=start+SPAN:
                    report(start,start+SPAN)
                    atomic('complete',str(t))
                    phase='14 天试验已结束'
                    return
                time.sleep(30)
                continue
            if start and t-last_report>=300:
                report(start,t)
                last_report=t
            if not start and not (STATE/'authorized').exists():
                if not qr_at:
                    time.sleep(2)
                    continue
                status=api('/auth/qr/status')
                if not status.get('login_status'):
                    phase='请用微信扫码并在手机上确认' if status.get('qr_code') else '等待二维码'
                    if t-qr_at>330 or (t-qr_at>65 and not status.get('qr_code')):
                        qr_at=0
                        phase='请重新获取二维码'
                    time.sleep(3)
                    continue
                phase='授权已确认，准备订阅'
                time.sleep(10)
                atomic('authorized',str(now()))
                qr_at=0
            if qr_at:
                if api('/auth/qr/status').get('login_status'):
                    qr_at=0
                    for v in p.values():
                        if v.get('error'):
                            v['due']=0
                    time.sleep(10)
                elif now()-qr_at>330:
                    qr_at=0
            if not start:
                phase='正在验证五个公众号的 RSS'
                feeds={f['id'] for f in api('/mps?limit=100')['list']}
            else:
                phase='对照运行中'
            for sid,name,biz in ACCOUNTS:
                v=p.setdefault(sid,{})
                fid=feed_id(biz)
                if now()<v.get('due',0) or (start and now()>=start+SPAN):
                    continue
                try:
                    if not start and fid not in feeds:
                        added=api('/mps',{'mp_id':biz,'mp_name':name,'avatar':''})
                        if added['id']!=fid:
                            raise ValueError('feed id mismatch')
                        v.update(due=now()+90,added=now())
                    else:
                        if not v.get('added') or now()-v['added']>=180:
                            api('/mps/update/'+fid+'?start_page=0&end_page=1')
                        n=read_list(sid,biz)
                        v.update(last=now(),count=n,due=now()+3600,error=False)
                        v.pop('added',None)
                except Exception as e:
                    v.update(error=True,failures=v.get('failures',0)+1,due=now()+(180 if not start else 3600))
                    print('check failed',sid,type(e).__name__)
                atomic('progress.json',json.dumps(p))
                time.sleep(15)
            if not start and all(p[sid].get('last') and not p[sid].get('error') for sid,_,_ in ACCOUNTS):
                start=now()
                atomic('started',str(start))
            if any(v.get('error') for v in p.values()):
                phase='部分订阅读取异常，检查授权或等待复查'
            time.sleep(15)
        except Exception as e:
            print('observe',type(e).__name__)
            phase='等待 RSS 服务连接'
            time.sleep(20)

class Page(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass
    def send(self,body,ctype='text/plain; charset=utf-8',code=200):
        self.send_response(code)
        self.send_header('Content-Type',ctype)
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.send_header('Cross-Origin-Resource-Policy','same-origin')
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        global qr_at,phase
        if (self.path!='/scan' or self.headers.get('Host')!=HOST or
            self.headers.get('Origin')!='http://'+HOST or self.headers.get('X-Trial')!='1' or
            (start and now()>=start+SPAN)):
            return self.send(b'',code=403)
        with lock:
            if not qr_at or now()-qr_at>315:
                try:
                    api('/auth/qr/code')
                    qr_at=now()
                    phase='等待二维码'
                except Exception:
                    return self.send(b'',code=503)
        self.send(b'ok')
    def do_GET(self):
        if self.headers.get('Host')!=HOST:
            return self.send(b'',code=403)
        path=self.path.split('?')[0]
        if path=='/':
            return self.send((HOME/'index.html').read_bytes(),'text/html; charset=utf-8')
        if path=='/status':
            def obj(f,default):
                return json.loads((STATE/f).read_text()) if (STATE/f).exists() else default
            p=obj('progress.json',{})
            counts={x[0]:x[1:] for x in obj('summary.json',[])}
            body={'phase':phase,'scanning':bool(qr_at),'begin':stamp(start),'end':stamp(start+SPAN) if start else '—',
                  'done':bool(start and now()>=start+SPAN),'rows':[]}
            for sid,name,_ in ACCOUNTS:
                v=p.get(sid,{})
                body['rows'].append([name,'检查失败' if v.get('error') else stamp(v.get('last')),*counts.get(name,['—']*5)])
            return self.send(json.dumps(body).encode(),'application/json')
        if path=='/report.csv' and (STATE/'result.csv').exists():
            return self.send((STATE/'result.csv').read_bytes(),'text/csv; charset=utf-8')
        if path=='/qr.png' and qr_at and now()-qr_at<305:
            try:
                with request.urlopen(BASE+'/static/wx_qrcode.png',timeout=5) as r:
                    image=r.read(512000)
                if image.startswith(b'\x89PNG') and len(image)>364:
                    return self.send(image,'image/png')
            except Exception:
                pass
        self.send(b'',code=404)

if __name__=='__main__':
    threading.Thread(target=observe,daemon=True).start()
    ThreadingHTTPServer(('0.0.0.0',18948),Page).serve_forever()
