"""One-shot USD-M market-data permission check. No account or trading APIs."""
from __future__ import annotations

import getpass
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import tempfile
import time
import warnings

HOST = 'fapi.binance.com'
QUERY = '/fapi/v1/historicalTrades?symbol=BTCUSDT&limit=1'
TEMPLATE = Path(__file__).resolve().parents[1] / 'cme-monitor-demo' / 'index.html'
MARKER = 'const deadline=0; /* LOCAL_DOM_DEADLINE */'
SESSION = 8 * 60 * 60


class CheckFailed(Exception):
    pass


def probe(key: str | None) -> tuple[int, bytes]:
    # Fixed TLS origin, no redirects, proxies, browser cookies or request logs.
    os.environ.pop("SSLKEYLOGFILE", None)
    try:
        import certifi
        context = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        context = ssl.create_default_context()
    conn = http.client.HTTPSConnection(HOST, timeout=12, context=context)
    try:
        conn.request('GET', QUERY, headers={'X-MBX-APIKEY': key} if key else {})
        res = conn.getresponse()
        return res.status, res.read(8192)
    finally:
        conn.close()


def verify(key: str) -> None:
    if not re.fullmatch(r'[a-zA-Z0-9_-]{16,160}', key):
        raise CheckFailed('API Key 格式不符。')
    # Fail closed if this endpoint no longer requires a key.
    status, _ = probe(None)
    if status != 401:
        raise CheckFailed(f'無法確認行情端點需要授權，HTTP {status}，未送出 Key。')
    status, payload = probe(key)
    if status != 200:
        raise CheckFailed(f'Binance 校驗未通過，HTTP {status}，請檢查讀取權、網路和 IP 限制。')
    try:
        rows = json.loads(payload)
        if not isinstance(rows, list) or len(rows) != 1:
            raise ValueError()
        t = rows[0]
        if not (type(t['id']) is int and type(t['time']) is int and
                type(t['isBuyerMaker']) is bool and float(t['price']) > 0 and float(t['qty']) > 0):
            raise ValueError()
    except (TypeError, ValueError, KeyError, OverflowError):
        raise CheckFailed('Binance 回應與逐筆成交格式不符。') from None


def page(template: str, now: int) -> str:
    if template.count(MARKER) != 1:
        raise CheckFailed('請更新本機 Smart DOM 頁面。')
    return template.replace(MARKER, f'const deadline={(now+SESSION)*1000};')


def main() -> int:
    if not sys.stdin.isatty() or len(sys.argv) != 1:
        print('請直接從終端機啟動，不接受命令列金鑰或重新導向。')
        return 1
    try:
        template = TEMPLATE.read_text(encoding='utf-8')
        print('BTCUSDT 永續 · Smart DOM 本機校驗\n只輸入唯讀 API Key。切勿輸入 Secret、密碼或私鑰。')
        print('Key 僅隨一次 HTTPS 行情請求送往 fapi.binance.com。程式不儲存或顯示 Key。')
        with warnings.catch_warnings():
            warnings.simplefilter('error', getpass.GetPassWarning)
            key = getpass.getpass('API Key（隱藏輸入，直接按 Enter 使用十檔） ')
        try:
            if key:
                verify(key)
            else:
                subprocess.run(['/usr/bin/open', str(TEMPLATE)], check=True)
                return 0
        finally:
            del key
        # Only a deadline enters this local file. No local web service or token.
        with tempfile.TemporaryDirectory(prefix='smart-dom-') as folder:
            target = Path(folder) / 'Smart DOM.html'
            with open(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w', encoding='utf-8') as out:
                out.write(page(template, int(time.time())))
            subprocess.run(['/usr/bin/open', str(target)], check=True)
            print('校驗成功。此頁最多使用 8 小時。暫存網頁將於 30 秒後清除，已載入的分頁可繼續使用。')
            time.sleep(30)
        return 0
    except CheckFailed as exc:
        print(str(exc))
    except (KeyboardInterrupt, EOFError, getpass.GetPassWarning):
        print('已取消，未開啟進階模式。')
    except (OSError, http.client.HTTPException, subprocess.SubprocessError, ValueError):
        print('無法安全完成校驗或開啟本機頁面。請檢查網路、憑證和安裝檔。')
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
