#!/usr/bin/env python3
"""A TCP proxy that forwards at a limited rate, so that a test can stop a station in the
middle of a large transfer.

    slowproxy.py LISTEN_PORT TARGET_HOST TARGET_PORT BYTES_PER_SECOND
"""
import socket
import sys
import threading
import time


def pump(src, dst, rate):
    chunk = 64 * 1024
    try:
        while True:
            data = src.recv(chunk)
            if not data:
                break
            dst.sendall(data)
            if rate:
                time.sleep(len(data) / rate)
    except OSError:
        pass
    finally:
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def main():
    port, host, target_port, rate = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    server = socket.create_server(("0.0.0.0", port), reuse_port=True)
    while True:
        client, _ = server.accept()
        try:
            upstream = socket.create_connection((host, target_port))
        except OSError:
            client.close()
            continue
        threading.Thread(target=pump, args=(client, upstream, rate), daemon=True).start()
        threading.Thread(target=pump, args=(upstream, client, 0), daemon=True).start()


if __name__ == "__main__":
    main()
