#!/usr/bin/env python3
"""CMS CompressedData with zlib (RFC 3274), for the OpenSSL partner: Alpine's OpenSSL is
built without zlib, so `openssl cms -compress` is not available.

    cmszlib.py compress IN OUT.der
    cmszlib.py uncompress IN.der OUT

The reader takes BER as BouncyCastle writes it: indefinite lengths, constructed strings.
"""
import sys
import zlib

ID_CT_COMPRESSED = bytes.fromhex("2a864886f70d0109100109")  # 1.2.840.113549.1.9.16.1.9
ID_ALG_ZLIB = bytes.fromhex("2a864886f70d0109100308")  # 1.2.840.113549.1.9.16.3.8
ID_DATA = bytes.fromhex("2a864886f70d010701")  # 1.2.840.113549.1.7.1


def tlv(tag, value):
    n = len(value)
    if n < 0x80:
        length = bytes([n])
    else:
        b = n.to_bytes((n.bit_length() + 7) // 8, "big")
        length = bytes([0x80 | len(b)]) + b
    return bytes([tag]) + length + value


def compress(content):
    alg = tlv(0x30, tlv(0x06, ID_ALG_ZLIB))
    encap = tlv(0x30, tlv(0x06, ID_DATA) + tlv(0xA0, tlv(0x04, zlib.compress(content))))
    compressed = tlv(0x30, tlv(0x02, b"\x00") + alg + encap)
    return tlv(0x30, tlv(0x06, ID_CT_COMPRESSED) + tlv(0xA0, compressed))


def parse(data, i):
    """Returns (tag, value, next index); a constructed value is a list of children."""
    tag = data[i]
    i += 1
    first = data[i]
    i += 1
    constructed = bool(tag & 0x20)
    if first == 0x80:  # indefinite length: children until 00 00
        children = []
        while data[i:i + 2] != b"\x00\x00":
            t, v, i = parse(data, i)
            children.append((t, v))
        return tag, children, i + 2
    if first & 0x80:
        k = first & 0x7F
        n = int.from_bytes(data[i:i + k], "big")
        i += k
    else:
        n = first
    value = data[i:i + n]
    if constructed:
        children, j = [], 0
        while j < len(value):
            t, v, j = parse(value, j)
            children.append((t, v))
        return tag, children, i + n
    return tag, value, i + n


def octets(node):
    tag, value = node
    if isinstance(value, list):  # constructed OCTET STRING, or an explicit wrapper
        return b"".join(octets(c) for c in value)
    return value


def uncompress(der):
    _, content_info, _ = parse(der, 0)
    assert content_info[0][1] == ID_CT_COMPRESSED, "not CompressedData"
    compressed = content_info[1][1][0][1]  # [0] EXPLICIT -> SEQUENCE
    encap = compressed[2][1]
    return zlib.decompress(octets(encap[1]))


if __name__ == "__main__":
    mode, src, dst = sys.argv[1:4]
    data = open(src, "rb").read()
    out = compress(data) if mode == "compress" else uncompress(data)
    open(dst, "wb").write(out)
