#!/usr/bin/env python3
"""Splits a multipart/signed entity into the exact bytes that were signed and the DER
signature, so that `openssl cms -verify -binary -inform DER -content` can check it.
OpenSSL's own S/MIME reader expects a base64 signature; AS2 implementations often send it
in binary.

    smimesplit.py BODY CONTENT_TYPE_OR_- OUT_CONTENT OUT_SIGNATURE

With "-", the body starts with its own headers (as an entity); otherwise CONTENT_TYPE is
the Content-Type header of the HTTP request that carried the body.
"""
import base64
import re
import sys


def split_headers(data):
    for sep in (b"\r\n\r\n", b"\n\n"):
        i = data.find(sep)
        if i >= 0:
            return data[:i].decode("latin-1"), data[i + len(sep):]
    return "", data


def header(headers, name):
    unfolded = re.sub(r"\r?\n[ \t]+", " ", headers)
    m = re.search(r"^" + name + r":[ \t]*(.*)$", unfolded, re.I | re.M)
    return m.group(1).strip() if m else ""


def strip(part):
    """A part starts with the line end after its delimiter and ends with the line end
    that belongs to the next delimiter."""
    if part.startswith(b"\r\n"):
        part = part[2:]
    elif part.startswith(b"\n"):
        part = part[1:]
    if part.endswith(b"\r\n"):
        part = part[:-2]
    elif part.endswith(b"\n"):
        part = part[:-1]
    return part


def main():
    body_path, ctype, out_content, out_sig = sys.argv[1:5]
    data = open(body_path, "rb").read()
    if ctype == "-":
        headers, data = split_headers(data)
        ctype = header(headers, "Content-Type")
    m = re.search(r'boundary="?([^";]+)"?', ctype, re.I)
    if not m:
        sys.exit("no boundary in " + ctype)
    parts = data.split(b"--" + m.group(1).encode())
    content, sig = strip(parts[1]), strip(parts[2])
    sig_headers, sig_body = split_headers(sig)
    if header(sig_headers, "Content-Transfer-Encoding").lower() == "base64":
        sig_body = base64.b64decode(b"".join(sig_body.split()))
    open(out_content, "wb").write(content)
    open(out_sig, "wb").write(sig_body)


if __name__ == "__main__":
    main()
