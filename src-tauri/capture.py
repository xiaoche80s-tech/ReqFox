"""ReqFox's private, read-only mitmdump addon. Events travel on stdout."""
import asyncio
import base64
import hashlib
import json
import os
import ssl
import sys
import threading
import time
from pathlib import Path

from mitmproxy import ctx, http

PROBE = os.environ.get("FLOWLENS_PROBE", "")
INSPECT_TLS = os.environ.get("FLOWLENS_TLS") == "1"
UPLOAD_SCOPE = os.environ.get("FLOWLENS_SESSION_CA")
MAX_BODY = 8 * 1024 * 1024


def emit(kind, **fields):
    print("FL:" + json.dumps(dict(kind=kind, **fields), ensure_ascii=True, separators=(",", ":")),
          flush=True)


def now():
    return int(time.time() * 1000)


def message(part):
    raw = part.raw_content
    headers = [[k.decode("latin1"), v.decode("latin1")] for k, v in part.headers.fields]
    return {
        "headers": headers, "version": part.http_version,
        "body": base64.b64encode(raw).decode("ascii")
        if raw is not None and len(raw) <= MAX_BODY else None,
    }


class Capture:
    async def running(self):
        if not PROBE:
            public = Path(ctx.options.confdir, "mitmproxy-ca-cert.pem")
            der = ssl.PEM_cert_to_DER_cert(public.read_text())
            emit("ca", fingerprint=hashlib.sha256(der).hexdigest().upper())
            ctx.master.shutdown()
            return
        # Quit on parent EOF, including a crashed desktop app.
        loop = asyncio.get_running_loop()
        if sys.platform == "win32":
            # Windows event loops cannot register a subprocess stdin pipe with add_reader.
            def wait_for_parent():
                try:
                    os.read(sys.stdin.fileno(), 1)
                finally:
                    loop.call_soon_threadsafe(ctx.master.shutdown)

            threading.Thread(target=wait_for_parent, daemon=True).start()
        else:
            loop.add_reader(sys.stdin.fileno(), self.control)
        addresses = ctx.master.addons.get("proxyserver").listen_addrs()
        if len(addresses) != 1 or addresses[0][0] != "127.0.0.1":
            ctx.master.shutdown()
            return
        spki = None
        if UPLOAD_SCOPE:
            from cryptography import x509
            from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

            public = Path(ctx.options.confdir, "mitmproxy-ca-cert.pem")
            cert = x509.load_pem_x509_certificate(public.read_bytes())
            key = cert.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
            spki = base64.b64encode(hashlib.sha256(key).digest()).decode("ascii")
        emit("ready", port=addresses[0][1], spki=spki)

    def control(self):
        if not os.read(sys.stdin.fileno(), 1):
            asyncio.get_running_loop().remove_reader(sys.stdin.fileno())
            ctx.master.shutdown()

    def http_connect(self, flow: http.HTTPFlow):
        if not INSPECT_TLS:
            emit("tunnel", id=flow.id, url=flow.request.url, at=now())

    def request(self, flow: http.HTTPFlow):
        req = flow.request
        if req.host == "probe.invalid":
            # Chromium may prefetch a favicon. Only a nonce on the right port counts.
            expected = "https" if INSPECT_TLS else "http"
            if req.path == "/" + PROBE and req.scheme == expected:
                emit("probe")
            upload = ""
            if UPLOAD_SCOPE:
                scope = "所有域名" if UPLOAD_SCOPE == "all" else "指定域名"
                upload = (f"<p><strong>文件上传抓包 · {scope}</strong>（直连地址除外）<br>"
                          "本窗口使用临时证书。本地代理可读取范围内的 HTTPS 请求和响应，"
                          "包括上传的文件。单条正文最多保留 8 MiB。</p>")
            page = """<!doctype html><html lang="zh"><meta charset="utf-8">
              <title>ReqFox · 已连接</title>
              <style>body{font:16px system-ui;background:#f6f6fb;color:#202137;
              margin:20vh auto;padding:32px;max-width:540px}strong{color:#5136f4}
              h1{font-size:32px}p{line-height:1.8}</style>
              <strong>ReqFox</strong><h1>调试窗口已连接</h1>
              <p>输入要调试的网址，或<a href="https://example.com/" rel="noreferrer">访问示例网页</a>。
              在 ReqFox 中选择请求即可查看请求头、响应和正文。</p>
              """ + upload + """<p>本窗口的请求可能含有登录凭证和其他私密内容。请只访问获准调试的站点。</p>
              <p>关闭此窗口前，请保存需要保留的内容。结束调试会清除本次登录状态。</p>"""
            flow.response = http.Response.make(200, page.encode(), {
                "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
            })
            return
        flow.metadata["start"] = int(req.timestamp_start * 1000)
        emit("request", id=flow.id, url=req.url, at=flow.metadata["start"],
             method=req.method, request=message(req))

    def responseheaders(self, flow: http.HTTPFlow):
        if flow.response.headers.get("content-type", "").lower().startswith("text/event-stream"):
            flow.response.stream = True

    def response(self, flow: http.HTTPFlow):
        if "start" in flow.metadata:
            emit("response", id=flow.id, at=now(), status=flow.response.status_code,
                 response=message(flow.response))

    def error(self, flow: http.HTTPFlow):
        if "start" in flow.metadata:
            emit("error", id=flow.id, at=now(), error=flow.error.msg[:500])

    def websocket_message(self, flow: http.HTTPFlow):
        # P1 only needs the handshake. Do not retain message history.
        del flow.websocket.messages[:-1]


addons = [Capture()]
