"""Local-only read-only Rithmic Ticker Plant bridge. No Rithmic credentials in the browser."""
import argparse
import json
import re
import secrets
import subprocess
import sys
import threading
import time
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from websockets.exceptions import ConnectionClosed
from probe import SYSTEMS, TEST_HOST, ProbeError, credentials, discover, open_ws, require_response
from wire import SDK_ACTIVE, TEMPLATE_VERSION, encode, decode
from rithmic_book import Book
from rithmic_rust import LIBRARY, RustBook, native_book
from replay.build import HERE, template


def page():
    html=template().replace("/* EVENTS */","[]").replace("/* MIDNIGHT */","[]")
    html=re.sub(r'connect-src [^"]+', "connect-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'none'", html, count=1)
    html=html.replace("</style>", (HERE/"rithmic.css").read_text()+"\n</style>",1)
    html=html.replace("<title>CME Monitor · Order Flow</title>", "<title>CME Monitor · Rithmic</title>")
    html=html.replace("/* LOCAL FEED */", (HERE/"rithmic.js").read_text())
    if "function ritSelect(" not in html or "r.ritHeat?.(c,g)" not in html:
        raise ValueError("Missing chart integration")
    return html.encode()


def select_book(engine, login):
    if engine == "auto":
        engine = "rust" if login == "test" and LIBRARY.is_file() else "python"
    if engine == "rust":
        try:
            native_book()
        except (ImportError, OSError) as exc:
            raise ProbeError(f"無法載入 Rust 訂單簿，請重新建置或指定 --engine python。{exc}") from exc
        return RustBook
    return Book


class Session:
    def __init__(self, args):
        self.args=args
        self.book_type=select_book(getattr(args,"engine","auto"), args.login)
        self.engine="Rust" if self.book_type is RustBook else "Python"
        self.lock=threading.Lock()
        self.stop=threading.Event()
        self.started=threading.Event()
        self.ready=threading.Event()
        self.last=time.monotonic()
        self.books={}
        self.epoch=0
        self.status="等待開啟圖表"
        self.error=False
        self.system=SYSTEMS[args.login]
        self.token=secrets.token_urlsafe(32)

    def reset(self,status):
        with self.lock:
            self.books={}
            self.epoch+=1
            self.status=status

    def run(self,login):
        retry=0
        while not self.stop.is_set():
            try:
                self.reset("連線中" if not retry else "連線中斷，正在重新同步")
                self.stream(login)
                return
            except (ProbeError,ValueError) as exc:
                msg=str(exc) if isinstance(exc,ProbeError) else "訊息格式不符"
                self.reset("連線停止 · "+msg)
                break
            except (ConnectionClosed,OSError,TimeoutError):
                retry+=1
                self.reset("連線中斷 · 舊簿已清除")
                if retry>3 or self.stop.wait(2**retry):break
            except Exception as exc:
                self.reset("連線停止 · "+type(exc).__name__)
                break
        self.error=True
        print(self.status,flush=True)
        self.ready.set()

    def stream(self,login):
        if self.system not in discover(self.args.host):
            raise ProbeError("閘道沒有指定的系統，未送出登入資料")
        if self.stop.is_set():return
        with open_ws(self.args.host) as ws:
            if self.stop.is_set():return
            def send(kind,**params):
                ws.send(encode(kind,**params))
            send(10,template_version=TEMPLATE_VERSION,user=login[0],password=login[1],
                 app_name=self.args.app,app_version="0.1.0",system_name=self.system,
                 infra_type=1,aggregated_quotes=False)
            response=decode(ws.recv(timeout=10))
            require_response(response,11)
            try:
                send(18)
                books={s:self.book_type(s,send,self.args.levels) for s in ("ES"+self.args.contract,"NQ"+self.args.contract)}
                for b in books.values():b.start()
                with self.lock:
                    self.books=books
                    self.status="已登入"
                print(self.system,"· 行情通道已登入",flush=True)
                self.ready.set()
                interval=min(5,max(0.5,(response.heartbeat_interval or 10)/2))
                last=beat=time.monotonic()
                check=0
                while not self.stop.is_set():
                    now=time.monotonic()
                    if now-last>max(20,3*interval):raise TimeoutError()
                    if now-beat>=interval:
                        send(18)
                        beat=now
                    if now-check>=.3:
                        with self.lock:
                            for b in books.values():b.reconcile(time.time())
                        check=now
                    try:frame=ws.recv(timeout=.2)
                    except TimeoutError:continue
                    last=time.monotonic()
                    m=decode(frame)
                    if m.template_id in (13,75,77):raise ProbeError("伺服器結束或拒絕請求 · "+str(m.template_id))
                    if m.template_id in (101,116,118,150,151,156,160):
                        with self.lock:
                            stamp=time.time()
                            for b in books.values():b.accept(m,stamp)
            finally:
                with suppress(Exception):send(12)

    def result(self,root,epoch,cursor):
        symbol=root+self.args.contract
        with self.lock:
            b=self.books.get(symbol)
            data=b.view(cursor if self.epoch==epoch else 0,time.time()) if b else {}
            return dict(symbol=symbol,epoch=self.epoch,connection=self.status,system=self.system,
                        stopped=self.error,limit=self.args.levels,engine=self.engine,**data)


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass

    def reply(self,code,data=b"",mime="text/plain"):
        self.send_response(code)
        self.send_header("Content-Type",mime+"; charset=utf-8")
        self.send_header("Content-Length",str(len(data)))
        self.send_header("Cache-Control","no-store")
        self.send_header("Referrer-Policy","no-referrer")
        self.send_header("X-Frame-Options","DENY")
        self.send_header("X-Content-Type-Options","nosniff")
        self.end_headers()
        with suppress(ConnectionError):self.wfile.write(data)

    def do_GET(self):
        s=self.server.session
        host="127.0.0.1:"+str(self.server.server_port)
        if self.headers.get("Host")!=host or self.headers.get("Origin","http://"+host)!="http://"+host:
            return self.reply(403)
        if self.path=="/":return self.reply(200,self.server.html,"text/html")
        if not secrets.compare_digest(self.headers.get("Authorization","").encode(),("Bearer "+s.token).encode()):
            return self.reply(403)
        match=re.fullmatch(r"/feed/(ES|NQ)/(\d{1,10})/(\d{1,12})",self.path)
        if not match:return self.reply(404)
        s.last=time.monotonic()
        s.started.set()
        data=s.result(match[1],int(match[2]),int(match[3]))
        return self.reply(200,json.dumps(data,separators=(",",":")).encode(),"application/json")

    def do_POST(self):
        s=self.server.session
        host="127.0.0.1:"+str(self.server.server_port)
        if (self.path!="/stop" or self.headers.get("Host")!=host or
            self.headers.get("Origin")!="http://"+host or
            not secrets.compare_digest(self.headers.get("Authorization","").encode(),("Bearer "+s.token).encode())):
            return self.reply(403)
        self.reply(200)
        s.stop.set()


def serve(s,login,launch,seconds=0):
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        server.session=s
        server.html=page()
        server.timeout=.25
        launch(f"http://127.0.0.1:{server.server_port}/#{s.token}")
        worker=None
        until=None
        try:
            while not s.stop.is_set():
                server.handle_request()
                if s.started.is_set() and worker is None:
                    worker=threading.Thread(target=s.run,args=(login,),daemon=True)
                    worker.start()
                if s.ready.is_set() and (seconds or s.error) and not until:
                    until=time.monotonic()+(seconds or 10)
                if time.monotonic()-s.last>90 or (until and time.monotonic()>=until):break
        finally:
            s.stop.set()
            if worker:worker.join(4)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--login",choices=SYSTEMS,default="test")
    p.add_argument("--host")
    p.add_argument("--app")
    p.add_argument("--contract")
    p.add_argument("--engine",choices=("auto","rust","python"),default="auto",
                   help="Auto uses a built Rust book on Test. Paper defaults to Python.")
    p.add_argument("--levels", type=int, choices=range(0,501), default=0, metavar="0..500",
                   help="Price levels per contract. Zero covers every visible level.")
    p.add_argument("--user-file")
    p.add_argument("--password-file")
    args=p.parse_args()
    if not SDK_ACTIVE:raise ProbeError("請先編譯官方 RProtocolAPI 套件")
    if args.login=="paper" and (not args.host or not args.app or not args.app.strip()):
        raise ProbeError("Paper Trading 需要官方核准的主機與應用程式名稱")
    args.host=args.host or TEST_HOST
    args.app=args.app or "CME Monitor"
    if not args.contract:args.contract=input("ES / NQ 合約月份（例如 2027 年 3 月為 H7） ").strip().upper()
    if not re.fullmatch(r"[HMUZ][0-9]{1,2}",args.contract):raise ProbeError("合約月份格式錯誤")
    session=Session(args)
    print(session.system,"·",session.engine,"訂單簿 · 僅讀取 CME 行情。請輸入此系統的帳密，輸入不回顯。")
    if session.system not in discover(args.host):raise ProbeError("此閘道沒有指定環境，未讀取帳密")
    serve(session,credentials(args),lambda url:subprocess.run(["/usr/bin/open",url],check=True))


if __name__=="__main__":
    try: main()
    except (KeyboardInterrupt,EOFError):pass
    except ProbeError as exc:print(str(exc));sys.exit(1)
    except Exception as exc:print("停止連線",type(exc).__name__);sys.exit(1)
