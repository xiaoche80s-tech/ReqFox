"""End-to-end TLS tests with two ephemeral CAs. No system trust changes."""
import base64
import http.client
import http.server
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
from contextlib import contextmanager

ROOT = Path(__file__).resolve().parent.parent / "src-tauri"
DUMP = ROOT / "binaries/mitmproxy.app/Contents/MacOS/mitmdump"
PROBE = "local-test"
ADDRESS = "127.0.0.1"
BIG = b"x" * (8 * 1024 * 1024 + 1)
RELEASE = threading.Event()


class Echo(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"data: first\n\n")
            self.wfile.flush()
            RELEASE.wait(timeout=8)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(BIG)))
        self.end_headers()
        self.wfile.write(BIG)


@contextmanager
def proxy(tls, ca_dir, trust):
    args = [DUMP, "-q", "--set", f"confdir={ca_dir}", "--mode", "regular@127.0.0.1:0",
            "--set", "connection_strategy=lazy", "--set", "upstream_cert=false",
            "--set", "stream_large_bodies=8m", "--set", "flow_detail=0", "-s", ROOT / "capture.py"]
    if trust:
        args += ["--set", f"ssl_verify_upstream_trusted_ca={trust}"]
    if not tls:
        args += ["--ignore-hosts", ".*"]
    env = dict(os.environ, FLOWLENS_PROBE=PROBE, FLOWLENS_TLS=str(int(tls)))
    for key in ["SSLKEYLOGFILE", "MITMPROXY_SSLKEYLOGFILE"]:
        env.pop(key, None)
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as proc:
        events = []
        ready = threading.Event()

        def read():
            for line in proc.stdout:
                if line.startswith(b"FL:"):
                    events.append(json.loads(line[3:]))
                    ready.set()

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        try:
            assert ready.wait(timeout=15) and events[0]["kind"] == "ready", events
            yield events[0]["port"], events
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                raise
            reader.join(timeout=2)
            assert proc.returncode == 0, proc.returncode


def connection(proxy_port, server, ca):
    # Trust only this test's explicit CA for the duration of this connection.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=ca)
    client = http.client.HTTPSConnection(ADDRESS, proxy_port, timeout=5, context=context)
    client.set_tunnel(ADDRESS, server.server_port)
    return client


def verify(server, folder):
    payload = '{"text":"本地 HTTPS 🌍"}'.encode()
    origin = folder / "origin.crt"
    ca = folder / "ca"
    public = ca / "mitmproxy-ca-cert.pem"
    with proxy(False, ca, None) as (port, events):
        client = connection(port, server, origin)
        client.request("POST", "/tunnel?secret=hidden", payload)
        response = client.getresponse()
        assert response.status == 200 and response.read() == payload
        client.close()
    assert [e["kind"] for e in events] == ["ready", "tunnel"], events
    assert str(server.server_port) in events[1]["url"] and "/tunnel" not in str(events)
    print("TLS tunnel forwarded verified HTTPS and retained only the connection target.")

    with proxy(True, ca, origin) as (port, events):
        client = connection(port, server, origin)
        try:
            client.request("POST", "/denied", payload)
            raise AssertionError("Client unexpectedly accepted an untrusted proxy CA")
        except ssl.SSLCertVerificationError:
            pass
        finally:
            client.close()
        client = connection(port, server, public)
        client.request("POST", "/echo", payload)
        response = client.getresponse()
        assert response.status == 200 and response.read() == payload
        client.close()
        client = connection(port, server, public)
        client.request("GET", "/stream")
        try:
            stream = client.getresponse()
            assert stream.readline() == b"data: first\n"
            RELEASE.set()
            assert stream.read() == b"\n"
        finally:
            RELEASE.set()
            client.close()
        client = connection(port, server, public)
        client.request("GET", "/large")
        assert client.getresponse().read() == BIG
        client.close()
    requests = {e["url"].split("/")[-1]: e for e in events if e["kind"] == "request"}
    replies = {e["id"]: e["response"] for e in events if e["kind"] == "response"}
    assert set(requests) == {"echo", "stream", "large"}, list(requests)
    echo = requests["echo"]
    assert base64.b64decode(echo["request"]["body"]) == payload
    assert base64.b64decode(replies[echo["id"]]["body"]) == payload
    assert replies[requests["large"]["id"]]["body"] is None
    assert replies[requests["stream"]["id"]]["body"] is None
    print("Isolated HTTPS inspection, CA rejection, streaming SSE and >8 MiB transfer passed.")

    with proxy(True, ca, None) as (port, _):
        client = connection(port, server, public)
        client.request("POST", "/untrusted-origin", payload)
        response = client.getresponse()
        assert response.status == 502, response.status
        client.close()
    print("Untrusted upstream certificate rejected.")


with tempfile.TemporaryDirectory(prefix="flowlens-test-") as name:
    folder = Path(name)
    cert, key = folder / "origin.crt", folder / "origin.key"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-days", "1", "-subj", "/CN=localhost", "-addext",
                    "subjectAltName=IP:127.0.0.1,DNS:localhost",
                    "-keyout", key, "-out", cert], stderr=subprocess.PIPE, check=True)
    with http.server.ThreadingHTTPServer((ADDRESS, 0), Echo) as server:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            verify(server, folder)
        finally:
            server.shutdown()
