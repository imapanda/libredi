"""AS2 messages and MDNs (RFC 4130) made and read with the openssl command only, for the partner of
the bench that is independent of every Java and Go station. as2send.py sends with it, receipts.py
answers with it.
"""
import base64
import hashlib
import os
import re
import subprocess
import tempfile
import uuid

import cmszlib
import smimesplit

CERTS = os.environ.get("CERTS_DIR", "/certs")
MIC_OPTIONS = "signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256"


def crlf(*lines):
    return "\r\n".join(lines).encode() + b"\r\n"


def openssl(*args, data=b""):
    """Runs openssl on temporary files: {in} and {out} in the arguments name them."""
    with tempfile.TemporaryDirectory() as folder:
        src, dst = os.path.join(folder, "in"), os.path.join(folder, "out")
        with open(src, "wb") as f:
            f.write(data)
        command = ["openssl"] + [a.format(**{"in": src, "out": dst}) for a in args]
        run = subprocess.run(command, capture_output=True, check=False)
        if run.returncode != 0:
            raise ValueError(run.stderr.decode(errors="replace").strip().splitlines()[-1])
        with open(dst, "rb") as f:
            return f.read()


def pem(name):
    return f"{CERTS}/{name}.pem"


def key(name):
    return f"{CERTS}/{name}.key"


def entity(headers, body):
    return crlf(*headers, "") + body


def mic(signed_part, algorithm="sha256"):
    return base64.b64encode(hashlib.new(algorithm, signed_part).digest()).decode()


def compress(part):
    return entity(
        ['Content-Type: application/pkcs7-mime; smime-type=compressed-data; name="smime.p7z"',
         "Content-Transfer-Encoding: binary"],
        cmszlib.compress(part))


def sign(part, signer, digest="sha256"):
    """A multipart/signed entity: its headers, then the body that carries the signature."""
    out = openssl("cms", "-sign", "-binary", "-crlfeol", "-md", digest, "-signer", pem(signer),
                  "-inkey", key(signer), "-in", "{in}", "-out", "{out}", data=part)
    return out


def encrypt(part, recipient, cipher="aes-256-cbc"):
    return openssl("cms", "-encrypt", "-binary", "-" + cipher, "-in", "{in}", "-outform", "DER",
                   "-out", "{out}", pem(recipient), data=part)


def decrypt(der, recipient):
    return openssl("cms", "-decrypt", "-binary", "-inform", "DER", "-in", "{in}", "-recip",
                   pem(recipient), "-inkey", key(recipient), "-out", "{out}", data=der)


def split_entity(data):
    """The Content-Type of an entity, unfolded, and its body."""
    headers, body = smimesplit.split_headers(data)
    return smimesplit.header(headers, "Content-Type"), body


def signed_part(content_type, body):
    """The bytes that were signed and the DER signature of a multipart/signed body."""
    boundary = re.search(r'boundary="?([^";]+)"?', content_type, re.I)
    if not boundary:
        raise ValueError("not a multipart: " + content_type)
    parts = body.split(b"--" + boundary.group(1).encode())
    content, signature = smimesplit.strip(parts[1]), smimesplit.strip(parts[2])
    headers, der = smimesplit.split_headers(signature)
    if smimesplit.header(headers, "Content-Transfer-Encoding").lower() == "base64":
        der = base64.b64decode(b"".join(der.split()))
    return content, der


def verify(content, der, signer):
    """Checks a detached signature against a pinned certificate, as AS2 partners do."""
    with tempfile.NamedTemporaryFile() as signature:
        signature.write(der)
        signature.flush()
        openssl("cms", "-verify", "-binary", "-inform", "DER", "-in", signature.name, "-content", "{in}",
                "-certfile", pem(signer), "-CAfile", pem(signer), "-purpose", "any", "-no_check_time",
                "-out", "{out}", data=content)


def read_mdn(content_type, body, signer):
    """What an MDN says: whether it is signed (and the signature checked), its fields."""
    signed = content_type.lower().startswith("multipart/signed")
    report = body
    if signed:
        report, der = signed_part(content_type, body)
        verify(report, der, signer)
    fields = {}
    for name in ("Disposition", "Original-Message-ID", "Received-Content-MIC"):
        found = re.search(rb"^" + name.encode() + rb":[ \t]*(.*?)\r?$", report, re.I | re.M)
        fields[name] = found.group(1).decode("latin-1").strip() if found else ""
    return {"signed": signed, "disposition": fields["Disposition"].split(";", 1)[-1].strip(),
            "original_id": fields["Original-Message-ID"], "mic": fields["Received-Content-MIC"].split(",")[0].strip()}


def mdn(original_id, as2_to, mic_line, disposition="processed", signer=None):
    """An MDN, signed when a signer is given: its Content-Type and its body."""
    boundary = "mdn-" + uuid.uuid4().hex
    fields = ["Reporting-UA: Libredi AS2 bench", f"Original-Recipient: rfc822; {as2_to}",
              f"Final-Recipient: rfc822; {as2_to}", f"Original-Message-ID: {original_id}"]
    if disposition:
        fields.append(f"Disposition: automatic-action/MDN-sent-automatically; {disposition}")
    if mic_line:
        fields.append(f"Received-Content-MIC: {mic_line}, sha-256")
    report_type = f'multipart/report; report-type=disposition-notification; boundary="{boundary}"'
    body = crlf(f"--{boundary}", "Content-Type: text/plain", "", "MDN of the Libredi AS2 bench.",
                f"--{boundary}", "Content-Type: message/disposition-notification", "", *fields, "",
                f"--{boundary}--")
    if signer is None:
        return report_type, body
    return split_entity(sign(entity([f"Content-Type: {report_type}"], body), signer))
