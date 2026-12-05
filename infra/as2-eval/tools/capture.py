#!/usr/bin/env python3
"""Stores every POST it gets (headers, then body) under /capture, and answers 200.

It is the OpenSSL partner's receiver: OpenAS2 sends it messages (without asking for an
MDN) and asynchronous MDNs; the test scripts then check them with openssl.
"""
import itertools
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

OUT = os.environ.get("CAPTURE_DIR", "/capture")
counter = itertools.count(1)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if "chunked" in self.headers.get("Transfer-Encoding", "").lower():
            body = self.read_chunked()
        else:
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        n = next(counter)
        kind = "mdn" if self.path.startswith("/mdn") else "msg"
        base = os.path.join(OUT, f"{n:04d}-{kind}")
        with open(base + ".headers", "w", encoding="utf-8") as f:
            for key, value in self.headers.items():
                f.write(f"{key}: {value}\n")
        with open(base + ".body", "wb") as f:
            f.write(body)
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def read_chunked(self):
        chunks = []
        while True:
            size = int(self.rfile.readline().split(b";")[0].strip(), 16)
            if size == 0:
                while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                    pass  # trailers
                return b"".join(chunks)
            chunks.append(self.rfile.read(size))
            self.rfile.readline()

    def log_message(self, fmt, *args):
        sys.stderr.write("capture: " + (fmt % args) + "\n")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1]) if len(sys.argv) > 1 else 8080), Handler).serve_forever()
