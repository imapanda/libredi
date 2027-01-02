#!/usr/bin/env python3
"""A partner whose receipts are wrong in one way each, to see what the gateway makes of them. It reads
the messages with openssl only and logs each one to /capture/receipts.log as a JSON line.

    receipts.py PORT

The path of the URL chooses the answer (MODES below).
"""
import http.client
import json
import socket
import sys
import threading
import time
from http.server import ThreadingHTTPServer

import as2kit
import capture

ME = "openssl"
LOG = "/capture/receipts.log"
lock = threading.Lock()


def signed_by(signer):
    return lambda message_id, to, mic: as2kit.mdn(message_id, to, mic, signer=signer)


MODES = {
    "good": signed_by(ME),
    "unsigned": lambda i, to, mic: as2kit.mdn(i, to, mic),
    "no-mic": lambda i, to, mic: as2kit.mdn(i, to, "", signer=ME),
    "no-disposition": lambda i, to, mic: as2kit.mdn(i, to, mic, "", signer=ME),
    "misnamed": lambda i, to, mic: as2kit.mdn(i.replace("<", "<./"), to, mic, signer=ME),
    "page": lambda i, to, mic: ("text/html", b"<html>Thank you</html>"),
    "other": lambda i, to, mic: as2kit.mdn("<another-message@libredi>", to, mic, signer=ME),
    "bad-mic": lambda i, to, mic: as2kit.mdn(i, to, as2kit.mic(b"another content"), signer=ME),
    "wrong-key": signed_by("stranger"),
    "expired": signed_by("expired"),
    "refused": lambda i, to, mic: as2kit.mdn(i, to, "", "processed/error: decryption-failed", signer=ME),
    "duplicate": lambda i, to, mic: as2kit.mdn(i, to, mic, "processed/warning: duplicate-document", signer=ME),
    "repeated": lambda i, to, mic: as2kit.mdn(i, to, "", "processed/error: unexpected-processing-error", signer=ME),
}
taken = set()


class Handler(capture.Handler):
    def do_POST(self):
        body = self.read_body()
        mode = self.path.strip("/")
        message_id = self.headers.get("Message-ID", "")
        with lock, open(LOG, "a", encoding="utf-8") as log:
            log.write(json.dumps({"mode": mode, "messageId": message_id, "at": time.time()}) + "\n")
        if mode == "silent":  # takes the message and never answers
            time.sleep(600)
            return
        if mode == "lost":  # the first receipt is lost on its way; the same message again is refused
            with lock:
                known = message_id in taken
                taken.add(message_id)
            if not known:
                self.close_connection = True
                return self.connection.shutdown(socket.SHUT_RDWR)
            return self.answer(200, *MODES["repeated"](message_id, self.headers.get("AS2-To", ""), ""))
        if mode == "moved":  # elsewhere, where the gateway must not go
            self.send_response(303)
            self.send_header("Location", "http://tools:8090/elsewhere")
            self.send_header("Content-Length", "0")
            return self.end_headers()
        if mode == "http-500":
            return self.answer(500)
        if mode in ("empty", "silent-async"):  # accepted, and no receipt ever comes
            return self.answer(200)
        asynchronous = mode.startswith("async-")
        part, _ = as2kit.signed_part(*as2kit.split_entity(as2kit.decrypt(body, "expired" if mode == "expired" else ME)))
        content_type, report = MODES[mode.removeprefix("async-").removesuffix("-twice")](
            message_id, self.headers.get("AS2-To", ""), as2kit.mic(part))
        if not asynchronous:
            return self.answer(200, content_type, report)
        self.answer(200)
        for _ in range(2 if mode.endswith("-twice") else 1):
            time.sleep(1)
            self.post_mdn(content_type, report)

    def do_GET(self):
        with lock, open(LOG, "a", encoding="utf-8") as log:
            log.write(json.dumps({"mode": "GET " + self.path}) + "\n")
        self.answer(200)

    def post_mdn(self, content_type, report):
        host = self.headers["Receipt-Delivery-Option"].removeprefix("http://").split("/")[0]
        connection = http.client.HTTPConnection(host, timeout=30)
        connection.request("POST", "/", body=report, headers={
            "Content-Type": content_type, "AS2-Version": "1.2", "Message-ID": f"<{time.time()}@mdn.test>",
            "AS2-From": self.headers["AS2-To"], "AS2-To": self.headers["AS2-From"], "Mime-Version": "1.0"})
        status = connection.getresponse().status
        with lock, open(LOG, "a", encoding="utf-8") as log:
            log.write(json.dumps({"mode": self.path.strip("/"), "asyncMdnStatus": status}) + "\n")

    def answer(self, status, content_type="text/plain", body=b""):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("AS2-Version", "1.2")
        self.send_header("AS2-From", self.headers.get("AS2-To", ""))
        self.send_header("AS2-To", self.headers.get("AS2-From", ""))
        self.send_header("Message-ID", f"<{time.time()}@mdn.test>")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), Handler).serve_forever()
