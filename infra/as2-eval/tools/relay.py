#!/usr/bin/env python3
"""Stands for the connectors, which post the asynchronous MDNs of the gateway to the partners: posts
what it gets to the address the message asked for, and marks it, so that a test sees that it came
this way.

    relay.py PORT
"""
import sys
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer

import capture


class Handler(capture.Handler):
    def do_POST(self):
        body = self.read_body()
        with open("/capture/relay.log", "a", encoding="utf-8") as log:
            log.write(self.path + "\n")
        asked = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)["to"][0]
        kept = ("content-type", "as2-", "message-id", "mime-version", "subject", "date")
        headers = {k: v for k, v in self.headers.items() if k.lower().startswith(kept)}
        request = urllib.request.Request(asked, data=body, headers={**headers, "X-Relayed": "1"}, method="POST")
        with urllib.request.urlopen(request, timeout=60) as answer:
            self.send_response(answer.status)
        self.send_header("Content-Length", "0")
        self.end_headers()


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), Handler).serve_forever()
