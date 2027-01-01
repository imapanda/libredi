#!/usr/bin/env python3
"""Runs the AS4 bench and checks every outcome. Standard library and the docker command only.

    python3 scripts/bench.py [--keep] [--only PHASE ...]

Phases: interop, security, reliability, volume, restarts. The report goes to results/report.md.
The command fails when an outcome is not the expected one, so a new version of Holodeck B2B that
behaves differently is seen. On a shared machine, run it under the heavy-work lock (README.md).
"""
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import uuid
import xml.sax.saxutils

ROOT = pathlib.Path(__file__).resolve().parent.parent
RUN = ROOT / "run"
PHASES = ["interop", "security", "reliability", "volume", "restarts"]
CORE = "http://docs.oasis-open.org/ebxml-msg/ebms/v3.0/ns/core/200704/"
AP = "urn:fdc:peppol.eu:2017:identifiers:ap"
DOCUMENT_TYPE = "busdox-docid-qns::urn:libredi:bench:order-1::Order##urn:libredi:bench:1.0::1.0"
B_URL, A_URL = "http://b:8080/holodeckb2b/as4", "http://a:8080/holodeckb2b/as4"
MIB = 1 << 20

# What a gateway needs and Holodeck B2B 8.1.1 does not do, by its documentation (README.md). These do
# not fail the command; if one passes one day, it does, so that the list is corrected.
KNOWN_GAPS = {
    "signed by another partner of the same authority",
    "unencrypted message, when the P-Mode asks for both",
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
    done = subprocess.run(["docker", *arguments], cwd=ROOT, capture_output=True, text=True)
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
            f"<Protocol><Address>{url}</Address><ReadTimeout>120000</ReadTimeout>"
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
        f"{security(receiver, own=not sends, sign=not sends, encrypt=encrypt, token=peppol_shape)}</Responder>"
        f"<Agreement><name>{agreement}</name></Agreement><Leg>{leg}"
        f"<DefaultDelivery>{delivery('mmd' if not sends else 'ebms')}</DefaultDelivery>"
        f"<UserMessageFlow><BusinessInfo><Action>{xml.sax.saxutils.escape(action)}</Action>"
        f"<Service><name>{service}</name>{service_type}</Service></BusinessInfo>"
        "<ErrorHandling><NotifyErrorToBusinessApplication>true</NotifyErrorToBusinessApplication></ErrorHandling>"
        "<PayloadProfile><UseAS4Compression>true</UseAS4Compression></PayloadProfile>"
        "</UserMessageFlow></Leg></PMode>\n"
    )


def configure() -> None:
    shutil.rmtree(RUN, ignore_errors=True)
    for station in ("a", "b"):
        for directory in ("certs", "pmodes", "data/msg_in", "data/msg_out", "data/files"):
            (RUN / station / directory).mkdir(parents=True)
    (RUN / "partner").mkdir()
    for path, _, _ in os.walk(RUN):
        os.chmod(path, 0o777)

    volume = f"{RUN}/partner:/data"
    docker("run", "--rm", "-u", "1000:1000", "-v", volume, "libredi-as4-eval/partner:1", "certs", "/data/certs")
    partners = {"a": ["b", "partner"], "b": ["a", "partner"]}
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
        docker("run", "--rm", *mounts, "--entrypoint", "sh", "libredi-as4-eval/holodeck:8.1.1", "-c", script)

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
    pmode("partner-to-b", "partner", "b", "b", action=DOCUMENT_TYPE, peppol_shape=True)
    url = "http://partner:8080/as4"
    pmode("a-to-partner", "a", "partner", "a", action=DOCUMENT_TYPE, url=url, peppol_shape=True)
    pmode("gives-up", "a", "b", "a", action="gives-up", url="http://partner:9/nobody", retries="2,2")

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
    return [p for p in (RUN / station / "data" / "msg_in").iterdir() if not p.name.endswith((".tmp", ".accepting"))]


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


def notified(station: str, message_id: str, signal: str) -> str | None:
    """The receipt or the error that the station reported for a message."""
    for path in inbox(station):
        if path.suffix == ".xml" and path.stat().st_size < MIB:
            text = path.read_text(errors="replace")
            if message_id in text and f"{signal}" in text:
                return text
    return None


def codes(text: str | None) -> str:
    return ", ".join(sorted({part[:9] for part in (text or "").split('errorCode="')[1:]})) or "none"


def stats(station: str) -> str:
    name = f"libredi-as4-eval-{station}-1"
    return docker("stats", "--no-stream", "--format", "{{.MemUsage}}, {{.CPUPerc}} of a CPU", name).strip()


def ready() -> None:
    for station in ("a", "b"):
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
    time.sleep(8)  # the workers start a few seconds after the listener


# --- Phases ----------------------------------------------------------------------------------------


def exchange(
    phase: str, name: str, sender: str, receiver: str, pmode_id: str, size: int = 0, seconds: float = 60
) -> bool:
    path, sha256 = unique_file(sender, name.replace(" ", "-"), size)
    started = time.monotonic()
    message_id = submit(sender, pmode_id, path, "application/octet-stream" if size else "application/EDIFACT")
    delivered = wait_for(lambda: deliveries(receiver, sha256), seconds)
    receipt = wait_for(lambda: notified(sender, message_id, "Receipt"), 20)
    took = time.monotonic() - started
    detail = f"{'delivered identical' if delivered else 'not delivered'}, {'receipt reported' if receipt else 'no receipt'}"
    return check(phase, name, bool(delivered and receipt), f"{detail}, {took:.1f} s from submission")


def interop() -> None:
    exchange("interop", "Holodeck A to Holodeck B", "a", "b", "a-to-b")
    exchange("interop", "Holodeck B to Holodeck A", "b", "a", "b-to-a")

    answer = json.loads(partner("send", B_URL, "/data/order.edi"))[0]
    wanted = b"urn:libredi:bench:order-1"
    arrived = wait_for(lambda: any(wanted in p.read_bytes() for p in inbox("b") if p.stat().st_size < MIB), 20)
    passed = answer.get("receipt") == "signed, digests match" and bool(arrived)
    check("interop", "Python library to Holodeck B", passed, json.dumps({k: v for k, v in answer.items() if k != "message_id"}))

    path, sha256 = unique_file("a", "to-partner")
    shutil.copy(path, RUN / "partner" / "plain")
    partner("envelope", "/data/plain", "/data/enveloped.xml")
    target = RUN / "a" / "data" / "files" / "enveloped.xml"
    shutil.copy(RUN / "partner" / "enveloped.xml", target)
    message_id = submit("a", "a-to-partner", target, "application/xml")
    log = RUN / "partner" / "received.jsonl"
    received = wait_for(lambda: log.exists() and [json.loads(line) for line in log.read_text().splitlines()], 30)
    receipt = wait_for(lambda: notified("a", message_id, "Receipt"), 20)
    passed = bool(received) and received[0].get("sha256") == sha256 and bool(receipt)
    check("interop", "Holodeck A to Python library", passed, f"{received}, {'receipt reported' if receipt else 'no receipt'}")


def refused(name: str, before: int, answer: dict, *expected: str) -> None:
    time.sleep(3)
    stored = len(inbox("b")) - before
    got = ", ".join(answer.get("errors") or []) or str(answer.get("answer") or answer.get("receipt"))
    check("security", name, any(code in got for code in expected) and not stored, f"{got}; files delivered: {stored}")


def security_phase() -> None:
    def attempt(*options: str) -> dict:
        return json.loads(partner("send", B_URL, "/data/order.edi", *options))[0]

    for name, options, *expected in (
        ("signed with a certificate of another authority", ("--sign-as", "rogue"), "EBMS:0101"),
        ("signed by another partner of the same authority", ("--sign-as", "stranger"), "EBMS:0101"),
        ("encrypted for another station", ("--encrypt-for", "stranger"), "EBMS:0102"),
        # The payload is both signed and encrypted: either check may be the one that fails.
        ("encrypted payload changed in transit", ("--tamper", "payload"), "EBMS:0101", "EBMS:0102"),
        ("signed header changed in transit", ("--tamper", "header"), "EBMS:0101"),
    ):
        before = len(inbox("b"))
        refused(name, before, attempt(*options), *expected)

    for name in ("unprotected", "unsigned", "unencrypted"):
        path, sha256 = unique_file("a", name)
        message_id = submit("a", name, path)
        error = wait_for(lambda: notified("a", message_id, "Error"), 15)
        delivered = deliveries("b", sha256)
        check("security", f"{name} message, when the P-Mode asks for both", not delivered, f"errors: {codes(error)}; delivered: {delivered}")


def reliability() -> None:
    message_id = f"{uuid.uuid4()}@bench.test"
    before = len(inbox("b"))
    answers = json.loads(partner("send", B_URL, "/data/order.edi", "--message-id", message_id, "--times", "2"))
    time.sleep(3)
    mentions = sum(message_id in p.read_text(errors="replace") for p in inbox("b") if p.suffix == ".xml")
    both = all(a.get("receipt") == "signed, digests match" for a in answers)
    detail = f"receipts: {[a.get('receipt') or a for a in answers]}; deliveries: {mentions}; files: {len(inbox('b')) - before}"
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
    error = wait_for(lambda: notified("a", message_id, "EBMS:0301"), 60)
    check("reliability", "receiver never back", bool(error), f"errors reported to the application: {codes(error)}")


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

    for size in (1, 50):
        exchange("volume", f"{size} MiB, A to B", "a", "b", "a-to-b", size * MIB, 120)
    check("volume", "memory after 50 MiB", True, f"sender {stats('a')}; receiver {stats('b')}")


def restarts() -> None:
    """A 50 MiB transfer at 5 MB/s, cut after four seconds."""
    if not exchange("restarts", "the same transfer, not disturbed", "a", "b", "slow", 50 * MIB, 90):
        raise RuntimeError("the transfer does not pass undisturbed, so cutting it would tell nothing (AS4_HEAP?)")
    for victim, signal in (("a", "TERM"), ("a", "KILL"), ("b", "TERM"), ("b", "KILL")):
        path, sha256 = unique_file("a", f"cut-{victim}-{signal}", 50 * MIB)
        message_id = submit("a", "slow", path, "application/octet-stream")
        wait_for(lambda: (RUN / "a/data/msg_out" / f"{message_id}.accepted").exists(), 60)
        time.sleep(4)
        already = deliveries("b", sha256)
        container = f"libredi-as4-eval-{victim}-1"
        docker("kill", "--signal", signal, container)
        wait_for(lambda: docker("inspect", "-f", "{{.State.Running}}", container).strip() == "false", 60)
        compose("start", victim)
        ready()
        delivered = wait_for(lambda: deliveries("b", sha256), 120, 1)
        receipt = wait_for(lambda: notified("a", message_id, "Receipt"), 60)
        error = None if receipt else notified("a", message_id, "errorCode")
        times = deliveries("b", sha256)
        side = "sender" if victim == "a" else "receiver"
        state = "acknowledged" if receipt else f"not acknowledged, errors reported: {codes(error)}"
        detail = f"delivered {times} time(s), {state}" + ("; the transfer had ended before the cut" if already else "")
        check("restarts", f"{side} stopped with SIG{signal} during a transfer", bool(delivered) and times == 1 and bool(receipt), detail)


def report() -> None:
    lines = [
        "# Results of the AS4 bench",
        "",
        f"Written by `scripts/bench.py` on {datetime.date.today()}. Holodeck B2B 8.1.1, Python library `as4` 0.2.0.",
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
    arguments = parser.parse_args()
    compose("build", "--quiet")
    try:
        configure()
        compose("up", "-d")
        ready()
        phases = {
            "interop": interop,
            "security": security_phase,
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
        (RUN / "logs.txt").write_text(logs)
        if not arguments.keep:
            # Not `--rmi local`, which spares the images that compose.yaml names.
            compose("down", "-v", "--rmi", "all", check_exit=False)
            for station in ("a", "b", "partner"):
                shutil.rmtree(RUN / station, ignore_errors=True)
        report()
    return 0 if results and not any("**no**" in verdict for *_, verdict in results) else 1


if __name__ == "__main__":
    sys.exit(main())
