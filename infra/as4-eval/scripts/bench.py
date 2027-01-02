#!/usr/bin/env python3
"""Runs the AS4 bench and checks every outcome. Standard library and the docker command only.

    python3 scripts/bench.py [--keep] [--only PHASE ...] [--attachments memory]

Phases: interop, security, names, reliability, volume, restarts. The report goes to results/report.md.
AS4_HEAP sets the heap of the stations.
The command fails when an outcome is not the expected one, so a new version of Holodeck B2B that
behaves differently is seen. On a shared machine, run it under the heavy-work lock (README.md).
"""
import argparse
import base64
import contextlib
import datetime
import hashlib
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import time
import uuid
import xml.etree.ElementTree
import xml.sax.saxutils

ROOT = pathlib.Path(__file__).resolve().parent.parent
RUN = ROOT / "run"
PHASES = ["interop", "security", "names", "reliability", "volume", "restarts"]
HOLODECK, PARTNER = "libredi-as4-eval/holodeck:8.1.1", "libredi-as4-eval/partner:1"
HEAP = os.environ.setdefault("AS4_HEAP", "1024m")
CORE = "http://docs.oasis-open.org/ebxml-msg/ebms/v3.0/ns/core/200704/"
AP = "urn:fdc:peppol.eu:2017:identifiers:ap"
DOCUMENT_TYPE = "busdox-docid-qns::urn:libredi:bench:order-1::Order##urn:libredi:bench:1.0::1.0"
B_URL, A_URL = "http://b:8080/holodeckb2b/as4", "http://a:8080/holodeckb2b/as4"
MIB = 1 << 20

# What a gateway needs and Holodeck B2B 8.1.1 does not do, by its documentation or by the standard
# (README.md). These do not fail the command; if one passes one day, it does, so that the list is
# corrected.
KNOWN_GAPS = {
    "signed by another partner of the same authority",
    "unencrypted message, when the P-Mode asks for both",
    "the identifier another partner has used",
}

results: list[tuple[str, str, str, str]] = []


def check(phase: str, name: str, passed: bool, detail: str) -> bool:
    if name in KNOWN_GAPS:
        verdict = "**no**: now met, correct KNOWN_GAPS" if passed else "known gap"
    else:
        verdict = "yes" if passed else "**no**"
    results.append((phase, name, detail, verdict))
    print(f"{verdict:10} {phase}: {name}: {detail}", flush=True)
    return passed


def docker(*arguments: str, check_exit: bool = True) -> str:
    done = subprocess.run(["docker", *arguments], cwd=ROOT, capture_output=True, text=True, timeout=600)
    if check_exit and done.returncode:
        raise RuntimeError(f"docker {' '.join(arguments)}: {done.stderr[-2000:]}")
    return done.stdout


def compose(*arguments: str, check_exit: bool = True) -> str:
    return docker("compose", "--profile", "as4-eval", *arguments, check_exit=check_exit)


def partner(*arguments: str) -> str:
    return compose("exec", "-T", "partner", "python3", "/usr/local/bin/partner.py", *arguments)


def wait_for(condition, seconds: float, step: float = 0.25):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if value := condition():
            return value
        time.sleep(step)
    return None


# --- Configuration -----------------------------------------------------------------------------


def security(station: str, *, own: bool, sign: bool, encrypt: bool, token: bool = False) -> str:
    """One party of a P-Mode: its key when it is the station itself, its certificate otherwise."""
    password = ' password="testas4"' if own else ""
    parts = ""
    if sign:
        parts += (
            f"<Signing><KeystoreAlias{password}>{station}</KeystoreAlias>"
            "<KeyReferenceMethod>BSTReference</KeyReferenceMethod></Signing>"
        )
    if encrypt:
        # Holodeck refers to the key by issuer and serial number unless told otherwise; the Peppol AS4
        # profile wants the certificate itself, in a binary security token.
        reference = "<KeyTransport><KeyReferenceMethod>BSTReference</KeyReferenceMethod></KeyTransport>" if token else ""
        parts += f"<Encryption><KeystoreAlias{password}>{station}</KeystoreAlias>{reference}</Encryption>"
    return f"<SecurityConfiguration>{parts}</SecurityConfiguration>" if parts else ""


def delivery(kind: str) -> str:
    return (
        "<DeliveryMethod>org.holodeckb2b.backend.file.NotifyAndDeliverOperation</DeliveryMethod>"
        f"<Parameter><name>format</name><value>{kind}</value></Parameter>"
        "<Parameter><name>deliveryDirectory</name><value>data/msg_in</value></Parameter>"
    )


def pmode(
    name: str,
    sender: str,
    receiver: str,
    holder: str,
    *,
    action: str,
    url: str = "",
    sign: bool = True,
    encrypt: bool = True,
    peppol_shape: bool = False,
    retries: str = "3,3,3,3,3,3,3,3",
) -> None:
    """Writes the P-Mode `name` in the station `holder`, as its sender or its receiver."""
    party_type = f' type="{AP}"' if peppol_shape else ""
    agreement = "urn:fdc:peppol.eu:2017:agreements:tia:ap_provider" if peppol_shape else "urn:libredi:bench:agreement"
    service, service_type = ("urn:libredi:bench:process:1", "cenbii-procid-ubl") if peppol_shape else ("orders", "")
    sends = holder == sender
    if sends:
        leg = (
            f"<Protocol><Address>{url}</Address><ReadTimeout>300000</ReadTimeout>"
            "<UseChunking>true</UseChunking></Protocol>"
            "<Receipt><NotifyReceiptToBusinessApplication>true</NotifyReceiptToBusinessApplication></Receipt>"
            f"<ReceptionAwareness><WaitIntervals>{retries}</WaitIntervals></ReceptionAwareness>"
        )
    else:
        leg = (
            "<Receipt><ReplyPattern>RESPONSE</ReplyPattern></Receipt>"
            "<ReceptionAwareness><UseDuplicateElimination>true</UseDuplicateElimination></ReceptionAwareness>"
        )
    service_type = f"<type>{service_type}</type>" if service_type else ""
    (RUN / holder / "pmodes" / f"{name}.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<PMode xmlns="http://holodeck-b2b.org/schemas/2014/10/pmode">'
        f'<id include="false">{name}</id><mep>{CORE}oneWay</mep><mepBinding>{CORE}push</mepBinding>'
        f"<Initiator><PartyId{party_type}>BENCH-{sender.upper()}</PartyId><Role>{CORE}initiator</Role>"
        f"{security(sender, own=sends, sign=sign, encrypt=False)}</Initiator>"
        f"<Responder><PartyId{party_type}>BENCH-{receiver.upper()}</PartyId><Role>{CORE}responder</Role>"
        f"{security(receiver, own=not sends, sign=True, encrypt=encrypt, token=peppol_shape)}</Responder>"
        f"<Agreement><name>{agreement}</name></Agreement><Leg>{leg}"
        f"<DefaultDelivery>{delivery('mmd' if not sends else 'ebms')}</DefaultDelivery>"
        f"<UserMessageFlow><BusinessInfo><Action>{xml.sax.saxutils.escape(action)}</Action>"
        f"<Service><name>{service}</name>{service_type}</Service></BusinessInfo>"
        "<ErrorHandling><NotifyErrorToBusinessApplication>true</NotifyErrorToBusinessApplication></ErrorHandling>"
        "<PayloadProfile><UseAS4Compression>true</UseAS4Compression></PayloadProfile>"
        "</UserMessageFlow></Leg></PMode>\n"
    )


def server_configuration(attachments: str) -> None:
    """Holodeck's own configuration file, with the parts of a message kept in memory (as it ships) or
    on the disk (three parameters that it ships commented out)."""
    text = docker("run", "--rm", "--network", "none", "--entrypoint", "cat", HOLODECK, "conf/holodeckb2b.xml")
    if attachments == "disk":
        for old, new in (
            ('<!--parameter name="cacheAttachments">', '<parameter name="cacheAttachments">'),
            ('<parameter name="attachmentDIR">', '<parameter name="attachmentDIR">/opt/holodeckb2b/temp'),
            ('<parameter name="sizeThreshold">4000</parameter-->', '<parameter name="sizeThreshold">1000000</parameter>'),
        ):
            if text.count(old) != 1:
                raise RuntimeError(f"Holodeck's configuration has changed: {old}")
            text = text.replace(old, new)
    (RUN / "holodeckb2b.xml").write_text(text)


def configure(attachments: str) -> None:
    shutil.rmtree(RUN, ignore_errors=True)
    for station in ("a", "b"):
        for directory in ("certs", "pmodes", "data/msg_in", "data/msg_out", "data/files"):
            (RUN / station / directory).mkdir(parents=True)
    (RUN / "partner").mkdir()
    for path, _, _ in os.walk(RUN):
        os.chmod(path, 0o777)

    volume = f"{RUN}/partner:/data"
    docker("run", "--rm", "--network", "none", "-u", "1000:1000", "-v", volume, PARTNER, "certs", "/data/certs")
    server_configuration(attachments)
    partners = {"a": ["b", "partner"], "b": ["a", "partner", "stranger"]}
    for station, others in partners.items():
        script = (
            "set -e; cd /out; rm -f *.jks; "
            f"keytool -importkeystore -noprompt -srckeystore /in/{station}.p12 -srcstoretype PKCS12 -srcstorepass testas4"
            f" -srcalias {station} -destalias {station} -destkeystore privatekeys.jks -deststoretype JKS"
            " -deststorepass secrets -destkeypass testas4; "
            "keytool -importcert -noprompt -alias ca -file /in/ca.pem -keystore trustedcerts.jks -storetype JKS"
            " -storepass trusted; "
        )
        for other in others:
            script += (
                f"keytool -importcert -noprompt -alias {other} -file /in/{other}.pem -keystore partnerkeys.jks"
                " -storetype JKS -storepass nosecrets; "
            )
        mounts = ["-v", f"{RUN}/{station}/certs:/out", "-v", f"{RUN}/partner/certs:/in:ro"]
        docker("run", "--rm", "--network", "none", *mounts, "--entrypoint", "sh", HOLODECK, "-c", script)

    for holder in ("a", "b"):
        pmode("a-to-b", "a", "b", holder, action="order", url=B_URL)
        pmode("b-to-a", "b", "a", holder, action="order", url=A_URL)
        # Ten seconds of transfer: a first retry after twenty.
        slow = "http://partner:9000/holodeckb2b/as4"
        pmode("slow", "a", "b", holder, action="slow", url=slow, retries="20,10,10,10")
        lossy = "http://partner:8080/lose-first-answer/1"
        pmode("lossy", "a", "b", holder, action="lossy", url=lossy)
    # The sender forgets a protection that the receiver's P-Mode asks for.
    for name, sign, encrypt in (("unprotected", False, False), ("unsigned", False, True), ("unencrypted", True, False)):
        pmode(name, "a", "b", "a", action=name, url=B_URL, sign=sign, encrypt=encrypt)
        pmode(name, "a", "b", "b", action=name)
    for sender in ("partner", "stranger"):
        pmode(f"{sender}-to-b", sender, "b", "b", action=DOCUMENT_TYPE, peppol_shape=True)
    url = "http://partner:8080/as4"
    pmode("a-to-partner", "a", "partner", "a", action=DOCUMENT_TYPE, url=url, peppol_shape=True)
    silent = "http://partner:8080/no-answer"
    pmode("no-answer", "a", "b", "a", action="no-answer", url=silent, retries="90,90")
    nobody = "http://partner:9/nobody"
    pmode("gives-up", "a", "b", "a", action="gives-up", url=nobody, retries="2,2")

    # Synthetic content only.
    line = "UNH+1+ORDERS:D:96A:UN'BGM+220+BENCH-1+9'DTM+137:20270101:102'NAD+BY+++BENCH BUYER'UNT+5+1'\n"
    files = RUN / "a" / "data" / "files"
    (files / "order.edi").write_text(line * 20)
    shutil.copy(files / "order.edi", RUN / "partner" / "order.edi")


# --- Sending and watching ------------------------------------------------------------------------


def unique_file(station: str, name: str, size: int = 0) -> tuple[pathlib.Path, str]:
    """A file no other test has sent: an order with its own number, or random bytes."""
    path = RUN / station / "data" / "files" / f"{name}-{uuid.uuid4().hex[:8]}"
    if size:
        path.write_bytes(os.urandom(size))
    else:
        path.write_text((RUN / "a/data/files/order.edi").read_text().replace("BENCH-1", path.name))
    return path, digest(path)


def digest(path: pathlib.Path) -> str:
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def submit(station: str, pmode_id: str, path: pathlib.Path, mime: str = "application/EDIFACT") -> str:
    """Drops a submission in the station's folder; returns its message identifier."""
    message_id = f"{uuid.uuid4()}@bench.test"
    properties = ""
    if pmode_id == "a-to-partner":
        properties = (
            '<MessageProperties><Property name="originalSender" type="iso6523-actorid-upis">0000:BENCH-SENDER</Property>'
            '<Property name="finalRecipient" type="iso6523-actorid-upis">0000:BENCH-RECIPIENT</Property>'
            "</MessageProperties>"
        )
    out = RUN / station / "data" / "msg_out"
    temporary = out / f"{message_id}.tmp"
    temporary.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<MessageMetaData xmlns="http://holodeck-b2b.org/schemas/2014/06/mmd">'
        f"<MessageInfo><MessageId>{message_id}</MessageId></MessageInfo>"
        f'<CollaborationInfo><AgreementRef pmode="{pmode_id}"/><ConversationId>{message_id}</ConversationId>'
        f"</CollaborationInfo>{properties}"
        f'<PayloadInfo deleteFilesAfterSubmit="false"><PartInfo containment="attachment" mimeType="{mime}"'
        f' location="../files/{path.name}"/></PayloadInfo></MessageMetaData>\n'
    )
    temporary.rename(out / f"{message_id}.mmd")
    return message_id


def inbox(station: str) -> list[pathlib.Path]:
    """What a station has delivered: messages, receipts and errors. It writes their description under
    another name first, and a payload in place."""
    return [p for p in (RUN / station / "data" / "msg_in").iterdir() if p.suffix != ".processing"]


def small_files(station: str) -> list[tuple[pathlib.Path, bytes]]:
    return [(p, p.read_bytes()) for p in inbox(station) if p.stat().st_size < MIB]


_digests: dict[pathlib.Path, tuple[int, str]] = {}


def deliveries(station: str, sha256: str) -> int:
    """How many delivered files have this content."""
    found = 0
    for path in inbox(station):
        size = path.stat().st_size
        if _digests.get(path, (None,))[0] != size:
            _digests[path] = (size, digest(path))
        found += _digests[path][1] == sha256
    return found


def notified(station: str, message_id: str, kind: str) -> str | None:
    """The signal ("Receipt" or "Error") that the station reported for a message."""
    for path, content in small_files(station):
        text = content.decode(errors="replace")
        if path.suffix != ".xml" or message_id not in text:
            continue
        with contextlib.suppress(xml.etree.ElementTree.ParseError):  # not whole yet
            # By element: the description of an error also holds the word "Receipt".
            if any(e.tag == f"{{{CORE}}}{kind}" for e in xml.etree.ElementTree.fromstring(text).iter()):
                return text
    return None


def delivered_from_partner(content: bytes) -> int:
    """How many delivered documents hold this file, which the Python station wraps in XML."""
    wrapped = base64.b64encode(content)
    return sum(wrapped in found for _, found in small_files("b"))


def received_by_partner(message_id: str) -> dict:
    """What the Python station noted of a message, once it has answered it."""
    log = RUN / "partner" / "received.jsonl"
    lines = log.read_text().splitlines() if log.exists() else []
    return next((event for event in map(json.loads, lines) if event["message_id"] == message_id), {})


def codes(text: str | None) -> str:
    return ", ".join(sorted({part[:9] for part in (text or "").split('errorCode="')[1:]})) or "none"


def stats(station: str) -> str:
    name = f"libredi-as4-eval-{station}-1"
    return docker("stats", "--no-stream", "--format", "{{.MemUsage}}, {{.CPUPerc}} of a CPU", name).strip()


def processor_seconds(station: str) -> float:
    """What the station has used since it started. Unlike a duration, it says something on a busy machine."""
    lines = compose("exec", "-T", station, "cat", "/sys/fs/cgroup/cpu.stat").splitlines()
    return int(dict(line.split() for line in lines)["usage_usec"]) / 1e6


def ready(stations: tuple[str, ...] = ("a", "b")) -> None:
    """Waits until the stations listen and have read their P-Modes. Holodeck only logs that it could not
    read one, and a test that needs it would then pass as a refusal."""
    for station in stations:
        listening = wait_for(
            lambda: subprocess.run(
                ["docker", "compose", "--profile", "as4-eval", "exec", "-T", station, "bash", "-c", "</dev/tcp/127.0.0.1/8080"],
                cwd=ROOT,
                capture_output=True,
            ).returncode
            == 0,
            120,
            1,
        )
        if not listening:
            raise RuntimeError(f"station {station} does not listen:\n{compose('logs', '--tail', '40', station)}")
        started = docker("inspect", "-f", "{{.State.StartedAt}}", f"libredi-as4-eval-{station}-1").strip()
        names = [p.stem for p in (RUN / station / "pmodes").iterdir()]

        def missing() -> list[str]:
            log = compose("logs", "--no-color", "--since", started, station)
            return [name for name in names if f"Added P-Mode [{name}]" not in log]

        if not wait_for(lambda: not missing(), 60, 2):
            raise RuntimeError(f"station {station} did not read the P-Modes {missing()}")
    time.sleep(6)  # the other workers start a few seconds after the listener


# --- Phases ----------------------------------------------------------------------------------------


def exchange(
    phase: str, name: str, sender: str, receiver: str, pmode_id: str, size: int = 0, seconds: float = 60
) -> bool:
    path, sha256 = unique_file(sender, name.replace(" ", "-"), size)
    started, used = time.monotonic(), (processor_seconds(sender), processor_seconds(receiver))
    message_id = submit(sender, pmode_id, path, "application/octet-stream" if size else "application/EDIFACT")
    delivered = wait_for(lambda: deliveries(receiver, sha256), seconds)
    receipt = wait_for(lambda: notified(sender, message_id, "Receipt"), 20)
    took = time.monotonic() - started
    detail = f"{'delivered identical' if delivered else 'not delivered'}, {'receipt reported' if receipt else 'no receipt'}"
    if size:
        spent = processor_seconds(sender) - used[0], processor_seconds(receiver) - used[1]
        detail += f", processor time {spent[0]:.0f} s for the sender and {spent[1]:.0f} s for the receiver"
    return check(phase, name, bool(delivered and receipt), f"{detail}, {took:.1f} s from submission")


def enveloped(path: pathlib.Path) -> pathlib.Path:
    """The file in the business envelope that the Python station asks for."""
    shutil.copy(path, RUN / "partner" / "plain")
    partner("envelope", "/data/plain", "/data/enveloped.xml")
    target = path.with_suffix(".enveloped.xml")
    shutil.copy(RUN / "partner" / "enveloped.xml", target)
    return target


def interop() -> None:
    exchange("interop", "Holodeck A to Holodeck B", "a", "b", "a-to-b")
    exchange("interop", "Holodeck B to Holodeck A", "b", "a", "b-to-a")

    answer, delivered = from_partner()
    passed = answer.get("receipt") == "signed, digests match" and delivered == 1
    check("interop", "Python library to Holodeck B", passed, f"{told(answer)}; delivered: {delivered}")

    path, sha256 = unique_file("a", "to-partner")
    message_id = submit("a", "a-to-partner", enveloped(path), "application/xml")
    received = wait_for(lambda: received_by_partner(message_id), 30) or {}
    receipt = wait_for(lambda: notified("a", message_id, "Receipt"), 20)
    passed = received.get("sha256") == sha256 and bool(receipt)
    what = "content identical" if received.get("sha256") == sha256 else received.get("error", "not received")
    check("interop", "Holodeck A to Python library", passed, f"{what}, {'receipt reported' if receipt else 'no receipt'}")


def from_partner(*options: str) -> tuple[dict, int]:
    """Sends a new content from the Python station to B: its answer, and how many times it was delivered."""
    content = f"BENCH {uuid.uuid4()}".encode()
    (RUN / "partner" / "sent.edi").write_bytes(content)
    answer = json.loads(partner("send", B_URL, "/data/sent.edi", *options))[0]
    delivered = wait_for(lambda: delivered_from_partner(content), 10) or 0
    return answer, delivered


def told(answer: dict) -> str:
    return str(answer.get("receipt") or answer.get("errors") or answer.get("answer") or answer)[:300]


def security_phase() -> None:
    answer, delivered = from_partner()
    check("security", "a correct message (control)", "receipt" in answer and delivered == 1, f"{told(answer)}; delivered: {delivered}")
    for name, options, *expected in (
        ("signed with a certificate of another authority", ("--sign-as", "rogue"), "EBMS:0101"),
        ("signed by another partner of the same authority", ("--sign-as", "stranger"), "EBMS:0101"),
        ("encrypted for another station", ("--encrypt-for", "stranger"), "EBMS:0102"),
        # The payload is both signed and encrypted: either check may be the one that fails.
        ("encrypted payload changed in transit", ("--tamper", "payload"), "EBMS:0101", "EBMS:0102"),
        ("signed header changed in transit", ("--tamper", "header"), "EBMS:0101"),
    ):
        answer, delivered = from_partner(*options)
        passed = any(code in told(answer) for code in expected) and not delivered
        check("security", name, passed, f"{told(answer)}; delivered: {delivered}")

    for name in ("unprotected", "unsigned", "unencrypted"):
        path, sha256 = unique_file("a", name)
        message_id = submit("a", name, path)
        error = wait_for(lambda: notified("a", message_id, "Error"), 15)
        delivered = deliveries("b", sha256)
        passed = not delivered and "EBMS:0103" in codes(error)
        detail = f"errors: {codes(error)}; delivered: {delivered}"
        check("security", f"{name} message, when the P-Mode asks for both", passed, detail)


def names() -> None:
    """What a message chooses never becomes a path, and nothing is acknowledged without being delivered."""
    path_like = "../../../../../tmp/chosen@bench.test"
    used = f"{uuid.uuid4()}@bench.test"
    for name, options in (
        ("a message identifier made like a path", ("--message-id", path_like)),
        ("a content identifier made like a path", ("--content-id", path_like)),
        ("a message identifier of 600 characters", ("--message-id", "x" * 590 + "@bench.test")),
        ("a message identifier (control)", ("--message-id", used)),
        ("the identifier another partner has used", ("--message-id", used, "--sign-as", "stranger", "--claim", "stranger")),
    ):
        before = outside_inbox()
        try:
            answer, delivered = from_partner(*options)
        except (RuntimeError, ValueError) as error:
            check("names", name, False, f"tells nothing: {error}"[-300:].replace("\n", " "))
            continue
        outside = outside_inbox() - before
        passed = delivered == ("receipt" in answer) and not outside and (delivered == 1 or "control" not in name)
        check("names", name, passed, f"{told(answer)}; delivered: {delivered}; files outside the inbox: {outside or 'none'}")


def outside_inbox() -> set[str]:
    """Files named after what a message chose, anywhere in station B but in its inbox."""
    found = set(compose("exec", "-T", "b", "sh", "-c", "find / -xdev -name '*chosen*' 2>/dev/null || true").split())
    return found | {str(p) for p in (RUN / "b").rglob("*chosen*") if p.parent.name != "msg_in"}


def reliability() -> None:
    message_id = f"{uuid.uuid4()}@bench.test"
    answers = json.loads(partner("send", B_URL, "/data/order.edi", "--message-id", message_id, "--times", "2"))
    time.sleep(3)
    mentions = sum(message_id.encode() in content for path, content in small_files("b") if path.suffix == ".xml")
    both = all(a.get("receipt") == "signed, digests match" for a in answers)
    detail = f"receipts: {[a.get('receipt') or a for a in answers]}; deliveries: {mentions}"
    check("reliability", "same message received twice", both and mentions == 1, detail)

    path, sha256 = unique_file("a", "lossy")
    message_id = submit("a", "lossy", path)
    receipt = wait_for(lambda: notified("a", message_id, "Receipt"), 60)
    time.sleep(3)
    detail = f"{'receipt after a retry' if receipt else 'no receipt'}; deliveries: {deliveries('b', sha256)}"
    check("reliability", "receipt lost once", bool(receipt) and deliveries("b", sha256) == 1, detail)

    compose("stop", "b")
    path, sha256 = unique_file("a", "down")
    message_id = submit("a", "a-to-b", path)
    time.sleep(8)
    compose("start", "b")
    receipt = wait_for(lambda: notified("a", message_id, "Receipt"), 90)
    detail = f"{'sent again and acknowledged' if receipt else 'no receipt'}; deliveries: {deliveries('b', sha256)}"
    check("reliability", "receiver down for a few seconds", bool(receipt) and deliveries("b", sha256) == 1, detail)
    ready()

    path, _ = unique_file("a", "gives-up")
    message_id = submit("a", "gives-up", path)
    error = wait_for(lambda: notified("a", message_id, "Error"), 60)
    check("reliability", "receiver never back", "EBMS:0301" in codes(error), f"errors reported to the application: {codes(error)}")


    path, _ = unique_file("a", "no-answer")
    submit("a", "no-answer", path)
    time.sleep(5)
    exchange("reliability", "one partner that does not answer holds nobody back", "a", "b", "a-to-b", seconds=20)


def volume() -> None:
    check("volume", "memory of a station at rest", True, stats("a"))
    count = 200
    sent = {}
    started = time.monotonic()
    for _ in range(count):
        path, sha256 = unique_file("a", "load")
        submit("a", "a-to-b", path)
        sent[sha256] = path
    arrived = wait_for(lambda: all(deliveries("b", sha) for sha in sent), 240, 1)
    took = time.monotonic() - started
    once = sum(deliveries("b", sha) == 1 for sha in sent)
    check("volume", f"{count} orders", bool(arrived) and once == count, f"{once} delivered exactly once, {took:.0f} s from the first submission")
    check("volume", "memory after the orders", True, f"sender {stats('a')}; receiver {stats('b')}")

    for size in (1, 10, 50):
        exchange("volume", f"{size} MiB, A to B", "a", "b", "a-to-b", size * MIB, 300)
    check("volume", "memory after 50 MiB", True, f"sender {stats('a')}; receiver {stats('b')}")


def restarts() -> None:
    """A 20 MiB transfer at 2 MB/s, so of ten seconds, cut once 2 MiB have passed."""
    if not exchange("restarts", "the same transfer, not disturbed", "a", "b", "slow", 20 * MIB, 150):
        raise RuntimeError("the transfer does not pass undisturbed, so cutting it would tell nothing (AS4_HEAP?)")
    for victim, signal_name in (("a", "TERM"), ("a", "KILL"), ("b", "TERM"), ("b", "KILL")):
        path, sha256 = unique_file("a", f"cut-{victim}-{signal_name}", 20 * MIB)
        before = transferred()
        message_id = submit("a", "slow", path, "application/octet-stream")
        if not wait_for(lambda: transferred() - before > 2 * MIB, 60):
            raise RuntimeError("the transfer did not begin")
        container = f"libredi-as4-eval-{victim}-1"
        docker("kill", "--signal", signal_name, container)
        if not wait_for(lambda: docker("inspect", "-f", "{{.State.Running}}", container).strip() == "false", 60):
            raise RuntimeError(f"station {victim} did not stop")
        cut = transferred() - before < 20 * MIB
        compose("start", victim)
        ready((victim,))
        delivered = wait_for(lambda: deliveries("b", sha256), 120, 1)
        receipt = wait_for(lambda: notified("a", message_id, "Receipt"), 45)
        error = None if receipt else notified("a", message_id, "Error")
        times = deliveries("b", sha256)
        side = "sender" if victim == "a" else "receiver"
        state = "acknowledged" if receipt else f"not acknowledged, errors reported: {codes(error)}"
        detail = f"delivered {times} time(s), {state}" + ("" if cut else "; tells nothing: the transfer was over")
        passed = cut and bool(delivered) and times == 1 and bool(receipt)
        check("restarts", f"{side} stopped with SIG{signal_name} during a transfer", passed, detail)


def transferred() -> int:
    """How many bytes the slow proxy has passed on since it started."""
    path = RUN / "partner" / "slow"
    return int(path.read_text()) if path.exists() else 0


def report(attachments: str) -> None:
    lines = [
        "# Results of the AS4 bench",
        "",
        f"Written by `scripts/bench.py` on {datetime.date.today()}. Holodeck B2B 8.1.1, heap {HEAP}, parts of a message "
        f"kept {'in memory, as it ships' if attachments == 'memory' else 'on the disk'}; Python library `as4` 0.2.0.",
        "",
        "| Phase | Test | As expected | Outcome |",
        "| --- | --- | --- | --- |",
    ]
    for phase, name, detail, verdict in results:
        lines.append(f"| {phase} | {name} | {verdict} | {detail.replace('|', '/')} |")
    (ROOT / "results" / "report.md").write_text("\n".join(lines) + "\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--keep", action="store_true", help="leave the stations running")
    parser.add_argument("--only", nargs="+", choices=PHASES, default=PHASES)
    parser.add_argument("--attachments", choices=["memory", "disk"], default="disk", help="where a station keeps them (it ships with memory)")
    arguments = parser.parse_args()
    if not re.fullmatch(r"\d+m", HEAP):
        parser.error("AS4_HEAP is a number of megabytes, such as 1024m")
    # So that the clean-up below also runs when the bench is stopped from outside.
    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda received, _: sys.exit(128 + received))
    compose("down", "-v", check_exit=False)  # what an interrupted run left, which holds the old folders
    compose("build", "--quiet")
    try:
        configure(arguments.attachments)
        compose("up", "-d")
        ready()
        phases = {
            "interop": interop,
            "security": security_phase,
            "names": names,
            "reliability": reliability,
            "volume": volume,
            "restarts": restarts,
        }
        for phase in arguments.only:
            try:
                phases[phase]()
            except Exception as error:  # a broken phase fails the run, and the next ones still tell something
                check(phase, "the phase ran to its end", False, f"{type(error).__name__}: {error}"[-600:].replace("\n", " "))
    finally:
        logs = compose("logs", "--no-color", check_exit=False)
        RUN.mkdir(exist_ok=True)
        (RUN / "logs.txt").write_text(logs)
        if not arguments.keep:
            # Not `--rmi local`, which spares the images that compose.yaml names.
            compose("down", "-v", "--rmi", "all", check_exit=False)
            for station in ("a", "b", "partner"):
                shutil.rmtree(RUN / station, ignore_errors=True)
        report(arguments.attachments)
    return 0 if results and not any("**no**" in verdict for *_, verdict in results) else 1


if __name__ == "__main__":
    sys.exit(main())
