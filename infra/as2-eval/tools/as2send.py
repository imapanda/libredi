#!/usr/bin/env python3
"""Sends a file to the gateway as the OPENSSL partner, built with openssl only, then checks the MDN:
signature by the receiver, disposition, and MIC against the one computed here. Each option breaks
one rule, for the security cases of the matrix. Prints one JSON line.

    as2send.py FILE [--compress] [--async] [options]
"""
import argparse
import glob
import http.client
import json
import os
import select
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import as2kit


def wait_async_mdn(message_id, receiver_cert, seconds):
    """The MDN posted to the capture server that names this message."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        for body_path in glob.glob("/capture/*-mdn.body"):
            with open(body_path, "rb") as f:
                body = f.read()
            with open(body_path[:-5] + ".headers", encoding="utf-8") as f:
                headers = dict(line.rstrip("\n").split(": ", 1) for line in f if ": " in line)
            content_type = next((v for k, v in headers.items() if k.lower() == "content-type"), "")
            if body[:13].lower() == b"content-type:":
                content_type, body = as2kit.split_entity(body)
            if message_id.encode() in body:
                if "X-Relayed" not in headers:
                    raise ValueError("the MDN came straight from the gateway")
                return as2kit.read_mdn(content_type, body, receiver_cert)
        time.sleep(0.2)
    raise TimeoutError("no asynchronous MDN")


def announce(url, headers, length, chunk, seconds):
    """Sends the headers of a message and the size of a body that never comes: the HTTP status."""
    host, port = urllib.parse.urlsplit(url).hostname, urllib.parse.urlsplit(url).port
    size = f"Content-Length: {length}\r\n\r\n" if length else f"Transfer-Encoding: chunked\r\n\r\n{chunk:x}\r\n"
    lines = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
    with socket.create_connection((host, port), timeout=seconds) as s:
        s.sendall(f"POST / HTTP/1.1\r\nHost: {host}\r\n{lines}{size}".encode())
        try:
            status = s.recv(4096).split(b" ")
            return int(status[1]) if len(status) > 1 else 0
        except OSError:
            return 0


def sent_badly(url, head, drip, wait):
    """A request of which the headers have no end, or the body comes a byte a second: the HTTP status."""
    at = urllib.parse.urlsplit(url)
    with socket.create_connection((at.hostname, at.port), timeout=wait) as s:
        s.sendall(b"POST / HTTP/1.1\r\nHost: gateway\r\nAS2-From: OPENSSL\r\nAS2-To: LIBREDI\r\n" + (b"Content-Length: 1000\r\n\r\n" if drip else b""))
        answer = b""
        try:
            for _ in range(wait if drip else head >> 10):
                s.sendall(b"x" if drip else b"X-Header: " + b"x" * 1012 + b"\r\n")
                if select.select([s], [], [], 1 if drip else 0)[0]:
                    break
            answer = s.recv(4096)
        except OSError:
            pass
        status = answer.split(b" ")
        return int(status[1]) if len(status) > 1 else 0


def crowd(url, connections, size):
    """Connections that announce a body and send nothing of it, open until this program ends."""
    at, opened = urllib.parse.urlsplit(url), []
    for n in range(connections):
        s = socket.create_connection((at.hostname, at.port), timeout=30)
        s.sendall(f"POST / HTTP/1.1\r\nHost: gateway\r\nAS2-From: OPENSSL\r\nAS2-To: LIBREDI\r\nMessage-ID: <{n}@crowd.test>"
                  f"\r\nContent-Type: application/pkcs7-mime\r\nContent-Length: {size}\r\n\r\nx".encode())
        opened.append(s)
    time.sleep(2)
    return opened


def main():
    p = argparse.ArgumentParser()
    p.add_argument("file")
    p.add_argument("--compress", action="store_true")
    p.add_argument("--compress-after", action="store_true", help="compress after signing")
    p.add_argument("--async", dest="asynchronous", action="store_true")
    p.add_argument("--id", default=f"<{uuid.uuid4()}@openssl.test>")
    p.add_argument("--from", dest="sender", default="OPENSSL")
    p.add_argument("--to", dest="receiver", default="LIBREDI")
    p.add_argument("--signer", default="openssl", help="certificate that signs, - for no signature")
    p.add_argument("--recipient", default="libredi", help="certificate encrypted to, - for clear")
    p.add_argument("--receiver-cert", default="libredi", help="certificate that must sign the MDN")
    p.add_argument("--digest", default="sha256")
    p.add_argument("--cipher", default="aes-256-cbc")
    p.add_argument("--tamper", choices=["content", "ciphertext"])
    p.add_argument("--zeros", type=int, default=0, help="add this many MB of zeros to the content")
    p.add_argument("--announce", type=int, help="only announce a body of this length")
    p.add_argument("--announce-chunk", type=int, help="only announce a chunk of this length")
    p.add_argument("--odd", choices=["parts", "headers", "elements"], help="send 60 MB made of these only, the smallest there are")
    p.add_argument("--lines", help="only send headers, the lines given here (with \\r and \\n)")
    p.add_argument("--chunks", action="store_true", help="send the body in chunks of one byte")
    p.add_argument("--head", type=int, help="only send headers of this length, without an end")
    p.add_argument("--drip", action="store_true", help="only send a body that comes a byte a second")
    p.add_argument("--crowd", type=int, default=0, help="send while this many connections announce 60 MB each")
    p.add_argument("--receipt-to", default="http://tools:8080/mdn", help="where an asynchronous MDN is asked for")
    p.add_argument("--url", default="http://as2-gateway:10080/")
    p.add_argument("--wait", type=int, default=90)
    a = p.parse_args()
    with open(a.file, "rb") as f:
        content = f.read() + bytes(a.zeros << 20)
    part = as2kit.entity(["Content-Type: application/EDIFACT", "Content-Transfer-Encoding: binary",
                          f'Content-Disposition: attachment; filename="{os.path.basename(a.file)}"'], content)
    if a.compress:
        part = as2kit.compress(part)
    mic = as2kit.mic(part)
    if a.signer != "-":
        part = as2kit.sign(part, a.signer, a.digest)
    if a.compress_after:
        part = as2kit.compress(part)
    if a.tamper == "content":
        part = part.replace(b"ORDERS", b"ORDERZ", 1)
    if a.odd == "parts":
        part = as2kit.entity(['Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary="b"'],
                             b"--b\r\n\r\n" * ((60 << 20) // 7) + b"--b--\r\n")
    elif a.odd == "headers":
        part = b"Content-Type: application/EDIFACT\r\n" + b"a:b\r\n" * ((60 << 20) // 5) + b"\r\n"
    elif a.odd == "elements":
        part = as2kit.entity(["Content-Type: application/pkcs7-mime; smime-type=compressed-data"], b"\x30\x80" + b"\x04\x01x" * (20 << 20))
    if a.recipient != "-":
        content_type = 'application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"'
        body = as2kit.encrypt(part, a.recipient, a.cipher)
        if a.tamper == "ciphertext":
            middle = len(body) // 2
            body = body[:middle] + bytes([body[middle] ^ 0xFF]) + body[middle + 1:]
    else:
        content_type, body = as2kit.split_entity(part)
    headers = {"AS2-Version": "1.2", "AS2-From": a.sender, "AS2-To": a.receiver, "Message-ID": a.id,
               "Content-Type": content_type, "Disposition-Notification-To": "openssl@example.test",
               "Disposition-Notification-Options": as2kit.MIC_OPTIONS}
    if a.asynchronous:
        headers["Receipt-Delivery-Option"] = a.receipt_to
    result = {"messageId": a.id, "http": 0, "ok": False, "signed": False, "disposition": "", "mic": "none"}
    began = time.time()
    if a.announce or a.announce_chunk:
        result["http"] = announce(a.url, headers, a.announce, a.announce_chunk, a.wait)
        print(json.dumps(result))
        return
    if a.lines:
        at = urllib.parse.urlsplit(a.url)
        with socket.create_connection((at.hostname, at.port), timeout=a.wait) as s:
            s.sendall(a.lines.encode().decode("unicode_escape").encode("latin-1"))
            status = s.recv(4096).split(b" ")
        result["http"] = int(status[1]) if len(status) > 1 else 0
        print(json.dumps(result))
        return
    if a.head or a.drip:
        result["http"] = sent_badly(a.url, a.head, a.drip, a.wait)
        print(json.dumps(result))
        return
    held = crowd(a.url, a.crowd, 60 << 20)
    result["crowd"] = len(held)
    if a.chunks:
        frames, body = b"".join(b"1\r\n" + body[i:i + 1] + b"\r\n" for i in range(len(body))) + b"0\r\n\r\n", None
        at = urllib.parse.urlsplit(a.url)
        connection = http.client.HTTPConnection(at.hostname, at.port, timeout=a.wait)
        connection.request("POST", "/", body=frames, headers={**headers, "Transfer-Encoding": "chunked"}, encode_chunked=False)
        answer = connection.getresponse()
        report = as2kit.read_mdn(answer.headers.get("Content-Type", ""), answer.read(), a.receiver_cert)
        result.update(http=answer.status, disposition=report["disposition"], ok=report["signed"] and report["mic"] == mic,
                      ms=round((time.time() - began) * 1000))
        print(json.dumps(result))
        return
    try:
        request = urllib.request.Request(a.url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=a.wait) as answer:
                result["http"], answer_type, answer_body = answer.status, answer.headers.get("Content-Type", ""), answer.read()
        except urllib.error.HTTPError as e:
            result["http"], answer_type, answer_body = e.code, e.headers.get("Content-Type", ""), e.read()
        if a.asynchronous:
            report = wait_async_mdn(a.id, a.receiver_cert, a.wait)
        elif answer_body:
            report = as2kit.read_mdn(answer_type, answer_body, a.receiver_cert)
        else:
            raise ValueError("no MDN in the answer")
        result.update(signed=report["signed"], disposition=report["disposition"])
        if report["mic"]:
            result["mic"] = "match" if report["mic"] == mic else "mismatch"
        result["ok"] = (report["signed"] and report["original_id"] == a.id and result["mic"] == "match"
                        and report["disposition"].split(";")[0].strip().lower() == "processed")
    except (OSError, ValueError, IndexError) as e:
        result["error"] = f"{type(e).__name__}: {e}"
    result["ms"] = round((time.time() - began) * 1000)
    print(json.dumps(result))


if __name__ == "__main__":
    sys.exit(main())
