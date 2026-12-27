"""Local Chromium PWA integration test; generated silent MP3 is only a test fixture."""
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent

def main():
    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp)
        app = root / 'tonemi'
        app.mkdir()
        for name in ('index.html', 'offline.js', 'sw.js'):
            shutil.copyfile(ROOT / name, app / name)
        (app / 'manifest.json').write_text(json.dumps({'name':'ToneMi','start_url':'./index.html','display':'standalone'}))
        from PIL import Image
        for n in (192,512):
            Image.new('RGB',(n,n),'white').save(app / f'icon-{n}.png')
        html = (app / 'index.html').read_text()
        paths = list(dict.fromkeys(json.loads(re.search(r'const audioMap=(\{.*?\});',html)[1]).values()))
        for kind, var in [('phrase','phraseData'),('sandhi','sandhiData')]:
            rows=json.loads(re.search(r'(?:const |,)'+var+r'=(\[.*?\])(?=,\w+=|;)',html)[1])
            paths += [f'audio/{kind}-{i}.mp3' for i in range(len(rows))]
        (app / 'assets.json').write_text(json.dumps(paths))
        (app / 'audio').mkdir()
        fixture=root/'test.mp3'
        subprocess.run(['ffmpeg','-y','-loglevel','error','-f','lavfi','-i','anullsrc=r=24000:cl=mono','-t','0.3',str(fixture)],check=True)
        for path in paths:
            shutil.copyfile(fixture,app/path)
        failure = {'enabled': True}
        class Handler(SimpleHTTPRequestHandler):
            def log_message(self,*args): pass
            def do_GET(self):
                if failure['enabled'] and self.path.startswith('/tonemi/audio/a3.mp3'):
                    self.send_error(503)
                else: super().do_GET()
        server=ThreadingHTTPServer(('127.0.0.1',0),lambda *a,**k: Handler(*a,directory=str(root),**k))
        threading.Thread(target=server.serve_forever,daemon=True).start()
        url=f'http://127.0.0.1:{server.server_port}/tonemi/'
        try:
            with sync_playwright() as pw:
                options={'args':['--no-sandbox','--autoplay-policy=no-user-gesture-required']}
                if os.environ.get('CHROMIUM_PATH'): options['executable_path']=os.environ['CHROMIUM_PATH']
                browser=pw.chromium.launch(**options)
                context=browser.new_context(viewport={'width':390,'height':844})
                page=context.new_page()
                errors=[]
                page.on('pageerror',lambda err:errors.append(str(err)))
                page.goto(url)
                page.wait_for_function("document.querySelector('#offline-title').textContent.includes('중단')", timeout=45000)
                partial=page.evaluate('offlineState.done')
                assert 0<partial<len(paths), partial
                print('PASS download interrupted with saved files:',partial,flush=True)
                context.set_offline(True)
                page.reload()
                page.wait_for_function("offlineState && offlineState.done > 0")
                assert page.evaluate('offlineState.done')==partial
                assert page.locator('#main').inner_text()
                print('PASS offline shell and partial progress survive reload',flush=True)
                failure['enabled']=False
                context.set_offline(False)
                # Reconnect resumes automatically; a visible manual resume button is also available.
                page.wait_for_function("offlineState && (offlineState.downloading || offlineState.ready)",timeout=20000)
                page.wait_for_function("offlineState && offlineState.ready",timeout=180000)
                assert page.evaluate('offlineState.done')==len(paths)
                print('PASS complete audio inventory cached:',len(paths),flush=True)
                context.set_offline(True)
                page.close()
                page=context.new_page()
                page.on('pageerror',lambda err:errors.append(str(err)))
                page.goto(url+'?guide=zh')
                page.wait_for_function("offlineState && offlineState.ready",timeout=30000)
                assert 'zh' in page.locator('#main').inner_text()
                # Actual offline HTTP response, including a media byte-range.
                range_result=page.evaluate("""async () => {
                  const r=await fetch('audio/a1.mp3',{headers:{Range:'bytes=0-31'}});
                  return [r.status,r.headers.get('content-range'),(await r.arrayBuffer()).byteLength];
                }""")
                assert range_result[0]==206 and range_result[1].startswith('bytes 0-31/') and range_result[2]==32,range_result
                for name in ['audio/a1.mp3','audio/phrase-0.mp3','audio/sandhi-0.mp3']:
                    assert page.evaluate("async path=>{let r=await fetch(path);return r.ok && (await r.arrayBuffer()).byteLength>0}",name)
                # Actual browser media playback from cached MP3 while disconnected.
                assert page.evaluate("""async()=>{const a=new Audio('audio/a1.mp3');await a.play();return !a.paused}""")
                page.evaluate("mark('a',1)")
                page.reload()
                page.wait_for_function("offlineState && offlineState.ready")
                assert page.evaluate("JSON.parse(localStorage.getItem('tonemi')).done.a1")
                print('PASS offline re-launch, guide deep link, range, MP3 playback, phrase/sandhi and learning history',flush=True)
                # Simulate partial eviction: the completed banner must not remain falsely green.
                page.evaluate("""async()=>{const key=(await caches.keys()).find(x=>x.startsWith('tonemi-audio-'));const c=await caches.open(key);await c.delete(new URL('audio/a1.mp3',location.href).href)}""")
                page.evaluate('refreshOffline(false)')
                page.wait_for_function("offlineState && !offlineState.ready")
                assert page.evaluate('offlineState.done')==len(paths)-1
                assert not errors,errors
                print('PASS storage eviction detected; no JavaScript errors',flush=True)
                browser.close()
        finally:
            server.shutdown()

if __name__=='__main__': main()
