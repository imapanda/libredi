#!/usr/bin/env python3
"""The independent AS4 station of the bench, on the Python library `as4`.

    partner.py certs DIR                 test certificates: two authorities and the stations
    partner.py serve                     receives messages, and runs the slow proxy
    partner.py send URL FILE [options]   sends one message and checks its receipt
    partner.py envelope FILE TARGET      wraps a file for a station that sends it to this one

The messages have the shape of the Peppol AS4 profile, because that is the profile the library
builds, but the certificates are made here, the identifiers are invented and nothing leaves the
bench.
"""
import argparse
import base64
import contextlib
import datetime
import hashlib
import http.client
import http.server
import json
import os
import pathlib
import socket
import sys
import threading
import time
import urllib.parse
import uuid

from as4 import AS4LocalPrivateKey, AS4References, SecurityPolicy, pinned_certificates
from as4.peppol import (
    build_peppol_message,
    create_peppol_external_party,
    create_peppol_internal_party,
    parse_peppol_message,
    parse_peppol_receipt,
)
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID
from lxml import etree

DATA = pathlib.Path("/data")
CERTS = DATA / "certs"
PASSWORD = b"testas4"
# A document type and a process that exist nowhere but here.
DOCUMENT_TYPE = "urn:libredi:bench:order-1::Order##urn:libredi:bench:1.0::1.0"
PROCESS = "urn:libredi:bench:process:1"
SENDER, RECIPIENT = "0000:BENCH-SENDER", "0000:BENCH-RECIPIENT"
AUTHORITIES = {"ca": "Libredi AS4 bench CA", "otherca": "Another bench CA"}
# station -> (party identifier, the name in its certificate; its authority)
STATIONS = {
    "a": ("BENCH-A", "ca"),
    "b": ("BENCH-B", "ca"),
    "partner": ("BENCH-PARTNER", "ca"),
    "stranger": ("BENCH-STRANGER", "ca"),
    "rogue": ("BENCH-PARTNER", "otherca"),
}


def make_certificates(directory: pathlib.Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    now = datetime.datetime.now(datetime.UTC)

    def issue(name, key, issuer_name, issuer_key, is_ca):
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        builder = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer_name or subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(hours=1))
            .not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.BasicConstraints(ca=is_ca, path_length=None), critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        )
        return builder.sign(issuer_key or key, hashes.SHA256())

    def write(name, key, certificate):
        (directory / f"{name}.pem").write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
        (directory / f"{name}.p12").write_bytes(
            pkcs12.serialize_key_and_certificates(
                name.encode(), key, certificate, None, serialization.BestAvailableEncryption(PASSWORD)
            )
        )

    authorities = {}
    for name, common_name in AUTHORITIES.items():
        key = rsa.generate_private_key(65537, 2048)
        certificate = issue(common_name, key, None, None, True)
        authorities[name] = (certificate, key)
        write(name, key, certificate)
    for name, (party, authority) in STATIONS.items():
        key = rsa.generate_private_key(65537, 2048)
        issuer, issuer_key = authorities[authority]
        write(name, key, issue(party, key, issuer.subject, issuer_key, False))


def certificate(name: str) -> x509.Certificate:
    return x509.load_pem_x509_certificate((CERTS / f"{name}.pem").read_bytes())


def internal_party(name: str, claim: str | None = None):
    key, own, _ = pkcs12.load_key_and_certificates((CERTS / f"{name}.p12").read_bytes(), PASSWORD)
    return create_peppol_internal_party(claim or STATIONS[name][0], own, AS4LocalPrivateKey(key))


def wrap(content: bytes) -> bytes:
    """Puts any file in an XML document, as the envelope requires."""
    return b'<Order xmlns="urn:libredi:bench:order-1"><File>' + base64.b64encode(content) + b"</File></Order>"


def unwrap(envelope: bytes) -> bytes:
    start, end = envelope.index(b"<File>") + 6, envelope.index(b"</File>")
    return base64.b64decode(envelope[start:end])


def envelope(content: bytes) -> bytes:
    """The business envelope (SBDH) around a file, for a station that does not build it itself."""
    from as4.profiles.peppol.document_identifier import BusdoxDocidQnsDocumentIdentifier
    from as4.profiles.peppol.message import PeppolAS4Message, PeppolAS4MessageBuilderArgs

    namespace = "http://www.unece.org/cefact/namespaces/StandardBusinessDocumentHeader"
    references = AS4References()
    document = PeppolAS4Message.get_standard_business_document(
        PeppolAS4MessageBuilderArgs(
            sender=SENDER,
            recipient=RECIPIENT,
            document_type_identifier=BusdoxDocidQnsDocumentIdentifier.from_identifier_value(DOCUMENT_TYPE),
            document_identification_instance_identifier=references.message_id,
            process_identifier=PROCESS,
            c1_country_id="FR",
        ),
        references,
    ).dump_to_xml(f"{{{namespace}}}StandardBusinessDocument")
    document.append(etree.fromstring(wrap(content)))
    return etree.tostring(document, xml_declaration=True, encoding="UTF-8")


def post(url: str, body: bytes, headers: dict[str, str]) -> tuple[int, bytes]:
    target = urllib.parse.urlsplit(url)
    connection = http.client.HTTPConnection(target.hostname, target.port, timeout=180)
    try:
        connection.request("POST", target.path, body=body, headers=headers)
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def build(payload: bytes, *, sign_as="partner", claim="partner", encrypt_for="b", message_id=None, content_id=None):
    given = {}
    if message_id:
        given["message_id"] = message_id
    if content_id:
        given["attachment_id_encrypted_data_id_map"] = {content_id: f"ED-{uuid.uuid4()}"}
    references = AS4References(**given)
    message = build_peppol_message(
        payload=payload,
        local_party=internal_party(sign_as, claim=STATIONS[claim][0]),
        remote_party=create_peppol_external_party("BENCH-B", certificate(encrypt_for)),
        sender=SENDER,
        recipient=RECIPIENT,
        sender_country_id="FR",
        document_type_identifier_scheme="busdox-docid-qns",
        document_type_identifier_value=DOCUMENT_TYPE,
        process_identifier=PROCESS,
        references=references,
    )
    body, boundary = message.get_request_data()
    return references, message, body, message.get_http_headers(boundary)


def send(arguments: argparse.Namespace) -> int:
    content = pathlib.Path(arguments.file).read_bytes()
    references, message, body, headers = build(
        wrap(content),
        sign_as=arguments.sign_as,
        claim=arguments.claim,
        encrypt_for=arguments.encrypt_for,
        message_id=arguments.message_id,
        content_id=arguments.content_id,
    )
    if arguments.tamper == "payload":
        # One bit in the middle of the encrypted attachment, which ends the message.
        position = len(body) - len(next(iter(message.mime_attachments.values()))) // 2
        body = body[:position] + bytes([body[position] ^ 1]) + body[position + 1 :]
    elif arguments.tamper == "header":
        # The recipient named in the signed header, same length.
        changed = body.replace(b"BENCH-RECIPIENT", b"BENCH-RECIPIENX", 1)
        assert changed != body
        body = changed

    outcomes = []
    for _ in range(arguments.times):
        try:
            status, answer = post(arguments.url, body, headers)
        except (OSError, http.client.HTTPException) as error:
            outcomes.append({"message_id": references.message_id, "answer": f"none: {type(error).__name__}"})
            continue
        outcome = {"message_id": references.message_id, "http": status}
        try:
            receipt = parse_peppol_receipt(answer, certificate("b"))
            if receipt.errors:
                outcome["errors"] = [f"{e.error_code} {e.short_description}" for e in receipt.errors]
            else:
                receipt.verify_non_repudiation(message.signed_references)
                outcome["receipt"] = "signed, digests match"
        except Exception as error:  # the bench reports whatever came back
            outcome["unreadable"] = f"{type(error).__name__}: {error}"[:300]
            outcome["answer"] = error_codes(answer) or answer[:300].decode("utf-8", "replace")
        outcomes.append(outcome)
    print(json.dumps(outcomes))
    return 0


def error_codes(answer: bytes) -> list[str]:
    """The ebMS errors of an answer, without trusting it: for answers the library refuses."""
    start, end = answer.find(b"<"), answer.rfind(b">")
    try:
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        root = etree.fromstring(answer[start : end + 1], parser)
    except (etree.XMLSyntaxError, ValueError):
        return []
    return [
        f"{e.get('errorCode')} {e.get('shortDescription')}"
        for e in root.iter("{http://docs.oasis-open.org/ebxml-msg/ebms/v3.0/ns/core/200704/}Error")
    ]


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    lost: set[str] = set()

    def body(self) -> bytes:
        if "chunked" not in self.headers.get("Transfer-Encoding", ""):
            return self.rfile.read(int(self.headers.get("Content-Length", 0)))
        parts = []
        while size := int(self.rfile.readline().split(b";")[0], 16):
            parts.append(self.rfile.read(size))
            self.rfile.readline()
        self.rfile.readline()
        return b"".join(parts)

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        body = self.body()
        if self.path.startswith("/lose-first-answer/"):
            self.forward_and_lose(body)
        elif self.path == "/no-answer":
            time.sleep(60)
            self.close_connection = True
        else:
            self.receive(body)

    def receive(self, body: bytes):
        policy = SecurityPolicy(signer_resolver=pinned_certificates(certificate("a")))
        exchange = parse_peppol_message(dict(self.headers), body, internal_party("partner"), security_policy=policy)
        event = {"message_id": exchange.message_id, "accepted": exchange.successful}
        if exchange.successful:
            content = unwrap(next(iter(exchange.message.decrypted_data.values())))
            event["sha256"] = hashlib.sha256(content).hexdigest()
        else:
            event["error"] = str(exchange.message.parse_error)[:300]
        headers, answer = exchange.build_signal()
        self.send_response(200)
        for name, value in headers.items():
            if name.lower() != "content-length":
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)
        with open(DATA / "received.jsonl", "a") as log:
            log.write(json.dumps(event) + "\n")

    def forward_and_lose(self, body: bytes):
        """Delivers the message to B. The first answer is thrown away with the connection, as when a
        network fails after the delivery; the next ones are returned."""
        headers = {"Content-Type": self.headers["Content-Type"]}
        status, answer = post("http://b:8080/holodeckb2b/as4", body, headers)
        key = self.path
        if key not in self.lost:
            self.lost.add(key)
            self.close_connection = True
            return
        self.send_response(status)
        self.send_header("Content-Type", "application/soap+xml; charset=utf-8")
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)

    def log_message(self, *_):
        pass


class SlowProxy:
    """Forwards to B at 2 MB/s, so that a test can stop a station in the middle of a transfer, and notes
    how much has gone through. When one side goes, the other one is told at once."""

    def __init__(self):
        self.passed = 0

    def run(self):
        server = socket.create_server(("0.0.0.0", 9000))
        while True:
            client, _ = server.accept()
            try:
                station = socket.create_connection(("b", 8080))
            except OSError:
                client.close()
                continue
            threading.Thread(target=self.pump, args=(client, station, 2_000_000), daemon=True).start()
            threading.Thread(target=self.pump, args=(station, client, 0), daemon=True).start()

    def pump(self, source: socket.socket, target: socket.socket, rate: int):
        with contextlib.suppress(OSError):
            while data := source.recv(64 * 1024):
                target.sendall(data)
                if rate:
                    self.passed += len(data)
                    (DATA / "slow.tmp").write_text(str(self.passed))
                    os.replace(DATA / "slow.tmp", DATA / "slow")
                    time.sleep(len(data) / rate)
        for side in (source, target):
            with contextlib.suppress(OSError):
                side.shutdown(socket.SHUT_RDWR)
            side.close()


def serve() -> int:
    threading.Thread(target=SlowProxy().run, daemon=True).start()
    server = http.server.ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print("partner ready", flush=True)
    threading.Event().wait()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("certs").add_argument("directory")
    commands.add_parser("serve")
    wrapper = commands.add_parser("envelope")
    wrapper.add_argument("source")
    wrapper.add_argument("target")
    sender = commands.add_parser("send")
    sender.add_argument("url")
    sender.add_argument("file")
    sender.add_argument("--message-id")
    sender.add_argument("--content-id")
    sender.add_argument("--claim", default="partner", choices=sorted(STATIONS))
    sender.add_argument("--times", type=int, default=1)
    sender.add_argument("--sign-as", default="partner", choices=sorted(STATIONS))
    sender.add_argument("--encrypt-for", default="b", choices=sorted(STATIONS))
    sender.add_argument("--tamper", choices=["payload", "header"])
    arguments = parser.parse_args()
    os.umask(0o022)
    if arguments.command == "certs":
        make_certificates(pathlib.Path(arguments.directory))
        return 0
    if arguments.command == "envelope":
        pathlib.Path(arguments.target).write_bytes(envelope(pathlib.Path(arguments.source).read_bytes()))
        return 0
    return serve() if arguments.command == "serve" else send(arguments)


if __name__ == "__main__":
    sys.exit(main())
