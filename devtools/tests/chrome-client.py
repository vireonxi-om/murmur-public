#!/usr/bin/env python3
"""Google Chrome for ext-core-run.sh --chrome: a throwaway profile whose history makes the address
bar complete "what" to whatever.test. That name is served from this process; every other host
fails to resolve, so nothing goes to the internet. Writes $MURMUR_TEST_OUT/chrome-ready."""
import http.server
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # let the profile be removed
out = os.environ['MURMUR_TEST_OUT']; d = tempfile.mkdtemp(prefix='mchrome-prof-')
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        s.send_response(200); s.send_header('Content-Type','text/html'); s.end_headers()
        s.wfile.write(b'<title>Whatever page</title>hi')
    def log_message(s,*a): pass
srv = http.server.ThreadingHTTPServer(('127.0.0.1',0),H); port = srv.server_port
threading.Thread(target=srv.serve_forever,daemon=True).start()
p = subprocess.Popen(['google-chrome',f'--user-data-dir={d}','--ozone-platform=wayland','--no-first-run','--no-default-browser-check','--password-store=basic',
  '--disable-background-networking','--disable-component-update','--disable-sync','--remote-debugging-port=0',
  f'--host-resolver-rules=MAP whatever.test:80 127.0.0.1:{port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank']+sys.argv[1:])
for _ in range(150):
    try: dp = open(d+'/DevToolsActivePort').read().split()[0]; break
    except Exception: time.sleep(.1)
import gi; gi.require_version('Soup','3.0')
from gi.repository import Soup, GLib
tabs = json.load(urllib.request.urlopen(f'http://127.0.0.1:{dp}/json')); ws = [t for t in tabs if t['type']=='page'][0]['webSocketDebuggerUrl']
loop = GLib.MainLoop(); s = Soup.Session()
def con(sess,res):
    global c; c = sess.websocket_connect_finish(res)
    c.connect('message', lambda *_: None)
    for i in range(4):
        GLib.timeout_add(400*i, lambda i=i: c.send_text(json.dumps({'id':i+1,'method':'Page.navigate','params':{'url':'http://whatever.test/','transitionType':'typed'}})))
    GLib.timeout_add(2600, lambda: (c.send_text(json.dumps({'id':9,'method':'Page.navigate','params':{'url':'about:blank'}})), False)[1])
    GLib.timeout_add(3400, lambda: (open(out+'/chrome-ready','w').write('x'), loop.quit(), False)[2])
s.websocket_connect_async(Soup.Message.new('GET', ws.replace('localhost','127.0.0.1')), None, None, 0, None, con); loop.run()
try:
    p.wait()
finally:
    shutil.rmtree(d, ignore_errors=True)
