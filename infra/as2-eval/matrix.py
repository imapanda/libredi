#!/usr/bin/env python3
"""The interoperability matrix of the AS2 gateway (#167): the image Libredi runs (infra/as2-gateway)
against four independent partners, and against one that breaks the rules one at a time. See README.md.

    matrix.py [--stations openssl,go,phase2,mendelson] [--keep] [--no-build] [--report FILE]

It builds the images, makes the certificates and the configuration, runs every case, writes the
report and removes its containers. The exit code is 1 when a case does not end as expected. Needs
Docker, and run/bin/as2-partner (README.md) for the go stations.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
RUN = os.path.join(HERE, "run")
EXCHANGE = os.path.join(RUN, "exchange")  # the folder the gateway shares with the connectors
FILES = os.path.join(RUN, "files")
ALL = ["openssl", "go", "phase2", "mendelson"]
# Variant of each exchange: (name, asynchronous MDN, compressed).
VARIANTS = [("sync MDN", False, False), ("async MDN", True, False),
            ("sync MDN, compressed", False, True), ("async MDN, compressed", True, True)]
SERVICES = {"go": ["gosync", "goasync", "gosyncz", "goasyncz"],
            "phase2": ["phase2", "phase2a", "phase2z", "phase2az"],
            "mendelson": ["mendelson", "mendelsona", "mendelsonz", "mendelsonaz"]}
MB = 1 << 20


class Bench:
    def __init__(self, stations):
        self.stations = stations
        self.rows = []
        # Seconds the gateway waits for a receipt: mendelson has taken 187 to read 50 MB on a busy machine.
        # And how long we wait for an outcome, which comes up to two minutes after that.
        self.receipt_wait = 300 if "mendelson" in stations else 100
        self.patience = self.receipt_wait + 200
        table = subprocess.run(["sh", os.path.join(HERE, "scripts", "partnerships.sh"), "list"],
                               capture_output=True, text=True, check=True).stdout
        self.endpoints = {line.split()[1]: line.split()[0] for line in table.splitlines()}
        self.modes = {line.split()[1]: line.split()[2].rsplit("/", 1)[-1] for line in table.splitlines()}

    def compose(self, *args, check=True, timeout=900):
        profiles = [x for s in self.stations for x in ("--profile", s)]
        run = subprocess.run(["docker", "compose", *profiles, *args], cwd=HERE, capture_output=True,
                             text=True, check=False, timeout=timeout,
                             env={**os.environ, "BENCH_UID": str(os.getuid()), "BENCH_GID": str(os.getgid()),
                                  "BENCH_RECEIPT_WAIT": str(self.receipt_wait)})
        if check and run.returncode != 0:
            sys.exit(f"docker compose {' '.join(args)} failed:\n{run.stdout}{run.stderr}")
        return run.stdout

    def log(self, service="as2-gateway"):
        return self.compose("logs", "--no-log-prefix", service)

    def json_line(self, service, *args, timeout=400):
        """Runs a command in a container and reads the JSON line it prints."""
        out = self.compose("exec", "-T", service, *args, check=False, timeout=timeout).strip()
        try:
            return json.loads(out.splitlines()[-1])
        except (ValueError, IndexError):
            return {"ok": False, "error": "no result: " + out[-200:]}

    def record(self, group, station, case, expected, outcome, ok, ms=None):
        self.rows.append({"group": group, "station": station, "case": case, "expected": expected,
                          "outcome": outcome, "ok": bool(ok), "ms": ms})
        print(f"{'ok  ' if ok else 'FAIL'} {group}: {station}, {case}: {outcome}", flush=True)

    # What the connectors do with the gateway: a file handed over, its outcome, what came in.

    def hand_over(self, partner, name):
        """Gives the gateway a file to send: written aside, then renamed into the partner's outbox."""
        delivery = uuid.uuid4().hex
        outbox = os.path.join(EXCHANGE, "outbox", self.endpoints.get(partner, partner))
        os.makedirs(outbox, exist_ok=True)
        hidden = os.path.join(outbox, "." + delivery)
        shutil.copyfile(os.path.join(FILES, name), hidden)
        os.rename(hidden, os.path.join(outbox, f"{delivery}|{name}"))
        return delivery

    def outcome(self, delivery):
        try:
            with open(os.path.join(EXCHANGE, "outcomes", delivery + ".json"), encoding="utf-8") as f:
                return json.load(f)
        except FileNotFoundError:
            return {}

    def wait_outcome(self, delivery, seconds):
        wait_for(lambda: self.outcome(delivery).get("outcome"), seconds)
        return self.outcome(delivery)

    def received(self, partner, digest):
        """The messages of a partner with this content: what the gateway says of each."""
        inbox, found = os.path.join(EXCHANGE, "inbox", self.endpoints[partner]), []
        for name in os.listdir(inbox) if os.path.isdir(inbox) else []:
            if name.endswith(".json"):
                with open(os.path.join(inbox, name), encoding="utf-8") as f:
                    fields = json.load(f)
                if fields["sha256"] == digest == sha256(os.path.join(inbox, name[:-5] + ".data")):
                    found.append(fields)
        return found


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(MB):
            digest.update(block)
    return digest.hexdigest()


def new_file(name, size=0):
    """A file of its own for each case, so that its content says which message it came from: of this size
    exactly when one is given, as the largest file there may be has one."""
    path = os.path.join(FILES, name)
    line = f"UNH+1+ORDERS:D:96A:UN'BGM+220+{name}+9'NAD+BY+++TEST BUYER'UNT+4+1'\n".encode()
    with open(path, "wb") as f:
        f.write(line * 20 + os.urandom(max(0, size - 20 * len(line))))
    return sha256(path)


def wait_for(probe, seconds, every=0.5):
    deadline = time.time() + seconds
    while True:
        value = probe()
        if value or time.time() > deadline:
            return value
        time.sleep(every)


def holding(content):
    """Every file the gateway keeps that holds these bytes, whatever its name."""
    found = []
    for root, _, names in os.walk(EXCHANGE):
        for name in names:
            path = os.path.join(root, name)
            try:
                with open(path, "rb") as f:
                    if content in f.read():
                        found.append(os.path.relpath(path, EXCHANGE))
            except FileNotFoundError:
                pass  # handed on meanwhile
    return found


def send_station(bench, station, service, name, asynchronous, compressed):
    """Has a partner station send a file to the gateway, and reads what it made of the receipt."""
    path, flags = "/files/" + name, f"async={int(asynchronous)}&compress={int(compressed)}"
    if station == "openssl":
        options = (["--async"] if asynchronous else []) + (["--compress"] if compressed else [])
        return bench.json_line("tools", "as2send.py", path, *options)
    if station == "mendelson":
        return bench.json_line(service, "station-send", path)
    partner = "partner=LIBREDI&" if station == "go" else ""
    result = bench.json_line("tools", "curl", "-sS", "-X", "POST", f"http://{service}:8082/send?{partner}file={path}&{flags}")
    if station == "go":
        result["ok"] = not result.get("error")
    return result


def received_by(bench, station, service):
    """SHA-256 of the files a partner station received."""
    if station == "mendelson":
        out = bench.compose("exec", "-T", service, "station-received", check=False)
    else:
        out = bench.compose("logs", "--no-log-prefix", service)
    lines = [line[line.index("{"):] for line in out.splitlines() if '"delivered"' in line and "{" in line]
    return [json.loads(line)["sha256"] for line in lines]


def inbound(bench, group, station, service, variant, name, asynchronous=False, compressed=False, size=0):
    digest = new_file(name, size)
    result = send_station(bench, station, service, name, asynchronous, compressed)
    stored = bench.received(service, digest)
    ok = result["ok"] and len(stored) == 1 and stored[0]["fileName"].endswith(name)
    bench.record(group, station, variant, "signed MDN with the right MIC, content stored",
                 "acknowledged, content identical" if ok else f"stored: {stored}, {json.dumps(result)}", ok, result.get("ms"))


def outbound(bench, group, station, service, variant, name, size=0):
    digest = new_file(name, size)
    began = time.time()
    outcome = bench.wait_outcome(bench.hand_over(service, name), bench.patience)
    ms = round((time.time() - began) * 1000)
    got = received_by(bench, station, service).count(digest)
    ok = outcome.get("outcome") == "delivered" and got == 1
    bench.record(group, station, variant, "signed MDN with the right MIC, content received",
                 "acknowledged, content identical" if ok else f"received: {got}, {json.dumps(outcome)}", ok, ms)


def interoperability(bench, station):
    services = SERVICES.get(station, ["openssl"] * 4)
    for (variant, asynchronous, compressed), service in zip(VARIANTS, services):
        inbound(bench, "partner to gateway", station, service, variant,
                f"in-{service}-{int(asynchronous)}{int(compressed)}.edi", asynchronous, compressed)
    if station != "openssl":
        for (variant, _, _), service in zip(VARIANTS, services):
            outbound(bench, "gateway to partner", station, service, variant, f"out-{service}.edi")
        return
    # Its server takes messages and is asked for no MDN: openssl decrypts, verifies and uncompresses.
    new_file("out-openssl.edi")
    bench.hand_over("openssl", "out-openssl.edi")
    checked = wait_for(lambda: [line for line in bench.compose(
        "exec", "-T", "tools", "sh", "/scripts/openssl-check.sh", check=False).splitlines() if "out-openssl.edi" in line], 30, 2)
    ok = checked and checked[0].startswith("OK ") and "compressed=yes" in checked[0]
    bench.record("gateway to partner", station, "no MDN asked, compressed", "content received",
                 "content identical" if ok else f"{checked}", ok)


def large_files(bench, station):
    service = SERVICES.get(station, ["openssl"])[0]
    inbound(bench, "50 MB file", station, service, "partner to gateway", f"in-50mb-{station}.bin", size=50 * MB)
    if station != "openssl":
        outbound(bench, "50 MB file", station, service, "gateway to partner", f"out-50mb-{station}.bin", size=50 * MB)
    for name in os.listdir(FILES):
        if "50mb-" in name:
            os.remove(os.path.join(FILES, name))


def received_messages(bench):
    """Messages the gateway must refuse, and the ones it must take. Each case: its name, the options of
    as2send.py, whether the content may be stored, a word of the answer."""
    group = "messages received"
    cases = [
        ("signed and encrypted (control)", [], True, "processed"),
        ("encrypted, not signed", ["--signer", "-"], False, "signed-message-required"),
        ("signed, not encrypted", ["--recipient", "-"], True, "processed"),
        ("signed with another key", ["--signer", "stranger"], False, "integrity-check-failed"),
        ("signed, then changed", ["--tamper", "content"], False, "integrity-check-failed"),
        ("encrypted data changed", ["--tamper", "ciphertext"], False, "error"),
        ("encrypted to another certificate", ["--recipient", "stranger"], False, "decryption-failed"),
        ("the partner's certificate expired", ["--from", "EXPIRED", "--signer", "expired"], False, "integrity-check-failed"),
        ("the certificate the partner is leaving", ["--from", "ROTATING", "--signer", "rotated"], True, "processed"),
        ("the certificate the partner moved to", ["--from", "ROTATING"], True, "processed"),
        ("encrypted to the certificate we are leaving",
         ["--recipient", "libredi-old", "--receiver-cert", "libredi-old"], True, "processed"),
        ("compressed after signing", ["--compress-after"], True, "processed"),
        ("signed with SHA-1, encrypted with 3DES (an old station)", ["--digest", "sha1", "--cipher", "des3"], True, "processed"),
        ("an unknown sender", ["--from", "NOBODY"], False, "http 500"),
        ("a station that is not ours", ["--to", "NOBODY"], False, "http 500"),
    ]
    for n, (case, options, taken, word) in enumerate(cases):
        name = f"case-{n}.edi"
        digest = new_file(name)
        sender = options[options.index("--from") + 1].lower() if "--from" in options else "openssl"
        result = bench.json_line("tools", "as2send.py", "/files/" + name, "--wait", "30", *options)
        stored = len(bench.received(sender, digest)) if sender in bench.endpoints else 0
        kept = holding(name.encode() + b"+9'")
        said = result.get("disposition") or f"HTTP {result.get('http')}"
        logged = taken or wait_for(lambda: [line for line in bench.log().splitlines() if "A message was refused" in line and result["messageId"] in line], 10)
        ok = stored == int(taken) and len(kept) == int(taken) and word in said.lower() and result["ok"] == taken and logged
        bench.record(group, "openssl", case, "taken" if taken else "refused, nothing stored",
                     f"{'taken' if stored else 'refused'}, {len(kept)} stored ({said})", ok, result.get("ms"))

    for case, size in (("an empty file", 0), ("a file of 60 MB, which Libredi would not record", 60 * MB)):
        digest = new_file("case-size.bin", size)
        if size == 0:
            os.truncate(os.path.join(FILES, "case-size.bin"), 0)
            digest = sha256(os.path.join(FILES, "case-size.bin"))
        result = bench.json_line("tools", "as2send.py", "/files/case-size.bin", "--wait", "120")
        said = result.get("disposition") or f"HTTP {result.get('http')}"
        stored = len(bench.received("openssl", digest))
        bench.record(group, "openssl", case, "refused, nothing stored", f"{stored} stored ({said})",
                     not result["ok"] and "error" in said.lower() and stored == 0)
    os.remove(os.path.join(FILES, "case-size.bin"))

    digest = new_file("case-twice.edi")
    twice = [bench.json_line("tools", "as2send.py", "/files/case-twice.edi", "--id", "<the-same-id@openssl.test>") for _ in "12"]
    stored = len(bench.received("openssl", digest))
    bench.record(group, "openssl", "the same Message-ID twice", "both acknowledged and stored (rule 4: the intake removes duplicates)",
                 f"{sum(r['ok'] for r in twice)} acknowledged, {stored} stored", all(r["ok"] for r in twice) and stored == 2)

    digest = new_file("case-named.edi")
    result = bench.json_line("tools", "as2send.py", "/files/case-named.edi", "--id", "<../../chosen/by-the-sender>")
    chosen = [p for p in files_of(EXCHANGE) if "chosen" in p or "by-the-sender" in p]
    stored = len(bench.received("openssl", digest))
    bench.record(group, "openssl", "a Message-ID made like a path", "taken, no file named after it (rule 9)",
                 f"{stored} stored, {len(chosen)} named after it", result["ok"] and stored == 1 and not chosen)

    for case, options in (("an announced length over the limit", ["--announce", "1500000000"]),
                          ("a chunk over the limit", ["--announce-chunk", "1500000000"]),
                          ("a small message that expands to 300 MB", ["--compress-after", "--zeros", "300"]),
                          ("60 MB of empty parts", ["--odd", "parts"]), ("60 MB of headers", ["--odd", "headers"]),
                          ("60 MB of ASN.1 elements of one byte", ["--odd", "elements"])):
        new_file("case-size.edi")
        result = bench.json_line("tools", "as2send.py", "/files/case-size.edi", "--wait", "60", *options)
        refused = result.get("http") == 413 or "error" in result.get("disposition", "").lower()
        alive = bench.json_line("tools", "as2send.py", "/files/case-size.edi", "--wait", "30")["ok"]
        bench.record(group, "openssl", case, "refused, and the gateway goes on (rule 10)",
                     f"{result.get('disposition') or 'HTTP ' + str(result.get('http'))}, next message {'taken' if alive else 'NOT taken'}",
                     refused and alive and starts(bench) == 1)


def files_of(folder):
    return [os.path.relpath(os.path.join(root, name), folder) for root, _, names in os.walk(folder) for name in names]


def starts(bench):
    """How many times the gateway started: a full heap stops it."""
    return bench.log().count("waiting for the configuration of the connectors")


def receipts(bench):
    """Receipts that must not count as a delivery, and the ones that must. Each case: the partner,
    its name, the outcome, a word of what the gateway says of it."""
    group = "receipts"
    cases = [
        ("r-good", "a correct MDN (control)", "delivered", ""),
        ("a-good", "a correct asynchronous MDN (control)", "delivered", ""),
        ("a-twice", "the asynchronous MDN posted twice", "delivered", ""),
        ("r-duplicate", "the partner has it already (processed/warning: duplicate-document)", "delivered", ""),
        ("r-unsigned", "an MDN that is not signed", "failed", "not signed"),
        ("a-unsigned", "an asynchronous MDN that is not signed", "failed", "past max wait time"),
        ("r-no-mic", "a signed MDN without a MIC", "failed", "no MIC"),
        ("a-no-mic", "a signed asynchronous MDN without a MIC", "failed", "no MIC"),
        ("r-no-disposition", "a signed MDN that does not say what became of the message", "failed", "no disposition"),
        ("a-no-disposition", "the same, asynchronous", "failed", "no disposition"),
        ("r-other", "a signed MDN that names another message", "failed", "another message"),
        ("a-misnamed", "an asynchronous MDN that does not write our Message-ID as we do", "failed", "past max wait time"),
        ("a-page", "a web page instead of an asynchronous MDN", "failed", "past max wait time"),
        ("r-bad-mic", "a signed MDN with the MIC of another content", "failed", "MIC"),
        ("a-bad-mic", "an asynchronous MDN with the MIC of another content", "failed", "MIC"),
        ("r-wrong-key", "an MDN signed with another key", "failed", "Signature Verification failed"),
        ("a-wrong-key", "an asynchronous MDN signed with another key", "failed", "past max wait time"),
        ("expired", "an MDN signed with the partner's expired certificate", "failed", "xpired"),
        ("r-refused", "a negative MDN (processed/error: decryption-failed)", "failed", "decryption-failed"),
        ("r-lost", "the receipt is lost, and the partner refuses the same message again", "failed", "unexpected-processing-error"),
        ("r-silent", "the partner takes the message and never answers", "failed", "timed out"),
        ("a-silent", "the asynchronous MDN never comes", "failed", "past max wait time"),
        ("r-empty", "HTTP 200 without an MDN", "failed", "Missing start boundary"),
        ("r-http-500", "HTTP 500", "failed", "Internal Server Error"),
        ("r-moved", "HTTP 303, to another address", "failed", "See Other"),
        ("down", "nobody listens", "failed", "refused"),
    ]
    new_file("receipt.edi")
    deliveries = [bench.hand_over(partner, "receipt.edi") for partner, *_ in cases]
    with concurrent.futures.ThreadPoolExecutor(len(cases)) as pool:
        outcomes = list(pool.map(lambda d: bench.wait_outcome(d, bench.patience), deliveries))
    answered = [json.loads(line) for line in bench.compose("exec", "-T", "tools", "cat", "/capture/receipts.log").splitlines()]
    reached = {(a["mode"], a.get("messageId")) for a in answered}
    for (partner, case, expected, word), delivery, outcome in zip(cases, deliveries, outcomes):
        disposition = (outcome.get("disposition") or "").split(";")[-1].strip()
        said = outcome.get("receiptProblem") or (disposition if "/" in disposition else "") or outcome.get("detail") or disposition
        # The partner had the message, and answered as it does in this case.
        got_there = partner == "down" or (bench.modes[partner], f"<{delivery}@libredi>") in reached
        bench.record(group, "openssl", case, expected, f"{outcome.get('outcome') or 'pending'} ({said.split(': /')[0]})",
                     outcome.get("outcome") == expected and word in said and got_there)
    visited = [a["mode"] for a in answered if a["mode"].startswith("GET")]
    bench.record(group, "openssl", "the other address", "never asked", f"{visited or 'not asked'}", not visited)
    sends = [a["messageId"] for a in answered if a["mode"] == "http-500"]
    bench.record(group, "openssl", "a message sent again", "the same Message-ID (rule 9)",
                 f"{len(sends)} attempts, {len(set(sends))} Message-ID", len(sends) == 2 and len(set(sends)) == 1)


def stops(bench):
    """The gateway stopped in the middle of a 50 MB transfer that takes ten seconds."""
    group = "stopped in the middle"

    def stop(signal):
        time.sleep(4)
        if signal == "TERM":
            bench.compose("restart", "as2-gateway")
        else:
            bench.compose("kill", "--signal", "KILL", "as2-gateway")
            bench.compose("start", "as2-gateway")

    def ready():
        new_file("ready.edi")
        return wait_for(lambda: bench.json_line("tools", "as2send.py", "/files/ready.edi")["ok"], 90, 2)

    for signal, expected in (("TERM", "delivered"), ("KILL", "interrupted")):
        name = f"slow-{signal}.bin"
        digest = new_file(name, 50 * MB)
        delivery = bench.hand_over("goslow", name)
        stop(signal)
        outcome = bench.wait_outcome(delivery, 60)
        got = received_by(bench, "go", "goslow").count(digest)
        bench.record(group, "go", f"sending, SIG{signal}",
                     "sent to the end, once" if signal == "TERM" else "said to be interrupted, for the connectors to send again",
                     f"{outcome.get('outcome') or 'pending'}, received {got} times",
                     outcome.get("outcome") == expected and got == int(signal == "TERM"))
        if signal == "KILL":
            ready()
            again = bench.hand_over("goslow", name)
            outcome = bench.wait_outcome(again, 60)
            got = received_by(bench, "go", "goslow").count(digest)
            bench.record(group, "go", "the same file handed over again", "delivered, once",
                         f"{outcome.get('outcome') or 'pending'}, received {got} times", outcome.get("outcome") == "delivered" and got == 1)

        ready()
        digest = new_file(name, 50 * MB)
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            sending = pool.submit(send_station, bench, "go", "goslow", name, False, False)
            stop(signal)
            result = sending.result()
        stored = len(bench.received("goslow", digest))
        up = ready()
        acknowledged = result["ok"]
        bench.record(group, "go", f"receiving, SIG{signal}", "stored and acknowledged, or neither",
                     f"stored {stored}, {'acknowledged' if acknowledged else 'not acknowledged'}; up again: {bool(up)}",
                     up and stored == int(acknowledged) and (signal == "TERM" or not stored))  # killed halfway
        os.remove(os.path.join(FILES, name))


def report(bench, path):
    lines = ["# The AS2 interoperability matrix, as measured", "",
             f"Written by `matrix.py` on {time.strftime('%Y-%m-%d')}; do not edit. The gateway of `infra/as2-gateway` "
             f"(OpenAS2 4.15.0), partners: {', '.join(bench.stations)}. {sum(r['ok'] for r in bench.rows)} of "
             f"{len(bench.rows)} cases ended as expected.", ""]
    for group in dict.fromkeys(r["group"] for r in bench.rows):
        lines += [f"## {group[0].upper() + group[1:]}", "", "| | Partner | Case | Expected | Outcome | ms |",
                  "| --- | --- | --- | --- | --- | --- |"]
        for r in bench.rows:
            if r["group"] == group:
                cells = [str(x).replace("|", "\\|") for x in (r["station"], r["case"], r["expected"], r["outcome"])]
                lines.append(f"| {'ok' if r['ok'] else '**FAIL**'} | {' | '.join(cells)} | {r['ms'] or '-'} |")
        lines.append("")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines).rstrip("\n") + "\n")


def many_at_once(bench):
    """More than the gateway has memory for: it takes turns, and stays up."""
    group, before = "many at once", starts(bench)
    small = new_file("case-crowd.edi")
    result = bench.json_line("tools", "as2send.py", "/files/case-crowd.edi", "--crowd", "200")
    bench.record(group, "openssl", "200 connections that announce 60 MB each and send nothing", "a message among them is taken (rule 10)",
                 "taken" if result["ok"] else json.dumps(result), result["ok"] and result.get("crowd") == 200 and len(bench.received("openssl", small)) == 1)

    names = [f"crowd-{n}.bin" for n in range(10)]
    digests = [new_file(name, 50 * MB) for name in names]
    with concurrent.futures.ThreadPoolExecutor(10) as pool:
        results = list(pool.map(lambda n: bench.json_line("tools", "as2send.py", "/files/" + n, "--wait", "300"), names))
    stored = sum(len(bench.received("openssl", digest)) for digest in digests)
    bench.record(group, "openssl", "ten files of 50 MB received at once", "all acknowledged and stored, once",
                 f"{sum(r['ok'] for r in results)} acknowledged, {stored} stored", all(r["ok"] for r in results) and stored == 10)

    partners = (["gosync", "goasync", "gosyncz", "goasyncz"] if "go" in bench.stations else []) + ["r-good"]
    deliveries = [bench.hand_over(partners[n % len(partners)], name) for n, name in enumerate(names)]
    with concurrent.futures.ThreadPoolExecutor(10) as pool:
        outcomes = [o.get("outcome") for o in pool.map(lambda d: bench.wait_outcome(d, bench.patience), deliveries)]
    bench.record(group, "go, openssl", "ten files of 50 MB sent at once", "all delivered",
                 f"{outcomes.count('delivered')} delivered", outcomes.count("delivered") == 10)
    for name in names:
        os.remove(os.path.join(FILES, name))

    for case, options, status in (("headers of 1 MB, without an end", ["--head", "1000000"], 431),
                                  ("a body that comes a byte a second", ["--drip", "--wait", "60"], 408),
                                  ("a header line that ends with a CR only", ["--lines", "POST / HTTP/1.1\\r\\nX: a\\rContent-Length: 2000000000\\r\\n\\r\\n"], 400),
                                  ("a request that is no message", ["--lines", "POST / HTTP/1.1\\r\\nContent-Length: 5\\r\\n\\r\\n"], 400)):
        got = bench.json_line("tools", "as2send.py", "/files/case-crowd.edi", *options)["http"]
        bench.record(group, "openssl", case, f"refused with HTTP {status} (rule 10)", f"HTTP {got}", got == status)
    digest = new_file("case-chunks.edi", 2 * MB)
    result = bench.json_line("tools", "as2send.py", "/files/case-chunks.edi", "--chunks")
    bench.record(group, "openssl", "a body of 2 MB in chunks of one byte", "taken, within 30 seconds",
                 "taken" if result["ok"] else json.dumps(result), result["ok"] and len(bench.received("openssl", digest)) == 1
                 and result["ms"] < 30000, result.get("ms"))
    restarts = starts(bench) - before
    bench.record(group, "openssl, go", "after all of them", "the gateway never stopped", f"{restarts} restarts", restarts == 0)


def nothing_lost(bench):
    """Each file handed over ends with an outcome, also where OpenAS2 says nothing of it."""
    group = "what OpenAS2 does not say"
    new_file("lost.edi")
    # More files than a partner that never answers takes in a minute: most wait, in the outbox.
    backlog = [bench.hand_over("r-silent", "lost.edi") for _ in range(60)]
    alone = {partner: bench.hand_over(partner, "lost.edi") for partner in ("nowhere", "999")}
    time.sleep(65)  # longer than a file may lie where nobody takes it
    config = os.path.join(RUN, "config")
    shutil.copytree(os.path.join(config, "1"), os.path.join(config, "3"))
    say_current(config, "3")
    taken = wait_for(lambda: "configuration 3 handed over" in bench.log(), 60, 2)
    waiting = len(os.listdir(os.path.join(EXCHANGE, "outbox", bench.endpoints["r-silent"])))
    with concurrent.futures.ThreadPoolExecutor(len(backlog)) as pool:
        ended = list(pool.map(lambda d: bench.wait_outcome(d, bench.patience), backlog))
    asked = sum(o.get("outcome") == "failed" and "timed out" in str(o.get("detail")) for o in ended)
    bench.record(group, "openssl", "a new configuration while files wait", "each waiting file is sent all the same",
                 f"{'taken' if taken else 'NOT taken'} while {waiting} waited, {asked} of 60 sent", taken and waiting > 5 and asked == 60)
    for partner, case, word in (("nowhere", "a partner without an address", "as2_url"),
                                ("999", "an endpoint without a partner", "no partner")):
        outcome = bench.wait_outcome(alone[partner], 120)
        bench.record(group, "openssl", case, "failed, with the reason (rule 3)", f"{outcome.get('outcome') or 'pending'} ({outcome.get('detail')})",
                     outcome.get("outcome") == "failed" and word in str(outcome.get("detail")))

    # Messages that come in without a pause while the certificates are replaced, as when a partner is added.
    new_file("steady.edi")
    until = time.time() + 60

    def steady(_):
        said = []
        while time.time() < until:
            said.append(bench.json_line("tools", "as2send.py", "/files/steady.edi", "--wait", "30")["ok"])
        return said

    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        streams = [pool.submit(steady, n) for n in range(4)]
        for version in ("4", "5"):
            shutil.copytree(os.path.join(config, "1"), os.path.join(config, version))
            say_current(config, version)
            wait_for(lambda: f"configuration {version} handed over" in bench.log(), 40, 1)
        said = [ok for stream in streams for ok in stream.result()]
    changes = sum(f"configuration {version} handed over" in bench.log() for version in "45")
    bench.record(group, "openssl", "messages that come in while the certificates are replaced", "every one taken",
                 f"{sum(said)} of {len(said)} taken during {changes} changes" if not all(said) else f"all taken during {changes} changes",
                 all(said) and len(said) > 20 and changes == 2)

    # An installation where nobody has added a partner yet.
    os.makedirs(os.path.join(config, "6"))
    with open(os.path.join(config, "6", "partnerships.xml"), "w", encoding="utf-8") as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<partnerships></partnerships>\n')
    say_current(config, "6")
    taken = wait_for(lambda: "configuration 6 handed over" in bench.log(), 40, 1)
    bench.record(group, "openssl", "a configuration without any partner", "taken: the first partner comes later",
                 "taken" if taken else "refused", taken)
    say_current(config, "3")
    wait_for(lambda: bench.log().count("configuration 3 handed over") > 1, 40, 1)

    # A version of the configuration that names a certificate it does not hold.
    shutil.copytree(os.path.join(config, "1"), os.path.join(config, "2"), dirs_exist_ok=True)
    os.remove(os.path.join(config, "2", "certificates", "expired.pem"))
    say_current(config, "2")
    refused = wait_for(lambda: "names the certificate expired" in bench.log(), 30, 2)
    digest = new_file("case-config.edi")
    ok = bench.json_line("tools", "as2send.py", "/files/case-config.edi")["ok"] and len(bench.received("openssl", digest)) == 1
    bench.record(group, "openssl", "a configuration without one of its certificates", "refused, the one before stays in use",
                 f"{'refused' if refused else 'NOT refused'}, a message is {'taken' if ok else 'NOT taken'}", refused and ok)
    say_current(config, "3")

    # The address an asynchronous receipt is asked for: it goes to the connectors, which compare it.
    asked = "http://tools:8095/42/elsewhere"
    bench.json_line("tools", "as2send.py", "/files/case-config.edi", "--async", "--receipt-to", asked, "--wait", "5")
    posted = bench.compose("exec", "-T", "tools", "cat", "/capture/relay.log").splitlines()
    expected = f"/{bench.endpoints['openssl']}?to=http%3A%2F%2Ftools%3A8095%2F42%2Felsewhere"
    bench.record(group, "openssl", "an asynchronous MDN asked for at the relay itself", "only ever posted to the address of the endpoint (rule 8)",
                 "posted there" if expected in posted else f"{posted[-3:]}", expected in posted and "/42/elsewhere" not in posted[:posted.index(expected) + 1])


def say_current(config, version):
    with open(os.path.join(config, ".current"), "w", encoding="utf-8") as f:
        f.write(version)
    os.rename(os.path.join(config, ".current"), os.path.join(config, "current"))


def replicas(bench):
    """Replicas that only receive, next to the one that sends."""
    group = "a replica that only receives"
    for case, options in (("sync MDN", []), ("async MDN", ["--async"])):
        digest = new_file("case-replica.edi" if not options else "case-replica-async.edi")
        result = bench.json_line("tools", "as2send.py", "/files/case-replica.edi" if not options else "/files/case-replica-async.edi",
                                 "--url", "http://as2-receiver:10080/", *options)
        stored = len(bench.received("openssl", digest))
        bench.record(group, "openssl", case, "signed MDN with the right MIC, content stored",
                     "acknowledged, content identical" if result["ok"] and stored == 1 else f"stored: {stored}, {json.dumps(result)}",
                     result["ok"] and stored == 1, result.get("ms"))
    digest = new_file("case-full.edi")
    result = wait_for(lambda: (r := bench.json_line("tools", "as2send.py", "/files/case-full.edi", "--url", "http://as2-full:10080/"))["http"] and r, 60, 2) or {}
    stored = len(bench.received("openssl", digest))
    bench.record(group, "openssl", "a disk that is nearly full", "HTTP 503: the partner sends again later",
                 f"HTTP {result.get('http')}, {stored} stored", result.get("http") == 503 and stored == 0)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--stations", default=",".join(ALL))
    p.add_argument("--keep", action="store_true", help="leave the containers running")
    p.add_argument("--no-build", action="store_true")
    p.add_argument("--report", default=os.path.join(RUN, "matrix.md"))
    a = p.parse_args()
    stations = a.stations.split(",")
    if not set(stations) <= set(ALL):
        sys.exit("unknown station: " + a.stations)
    bench = Bench(stations)
    bench.compose("down", "--volumes", "--remove-orphans", check=False)
    for folder in ("exchange", "capture", "config"):
        if os.path.isdir(os.path.join(RUN, folder)):
            shutil.rmtree(os.path.join(RUN, folder))
    if not a.no_build:
        bench.compose("build", timeout=1800)
    subprocess.run(["sh", "scripts/setup.sh"], cwd=HERE, check=True)
    try:
        try:
            bench.compose("up", "--detach", "--wait", "--wait-timeout", "300")
        except SystemExit:
            print(bench.compose("logs", "--tail", "30", check=False))
            raise
        for station in stations:
            interoperability(bench, station)
        for station in stations:
            large_files(bench, station)
        received_messages(bench)
        receipts(bench)
        nothing_lost(bench)
        many_at_once(bench)
        replicas(bench)
        if "go" in stations:
            stops(bench)
    finally:
        report(bench, a.report)  # also of a run that stops halfway
        with open(os.path.join(RUN, "as2-gateway.log"), "w", encoding="utf-8") as f:
            f.write(bench.compose("logs", "--no-log-prefix", "as2-gateway", check=False))
        if not a.keep:
            bench.compose("down", "--volumes", "--remove-orphans", check=False)
    failed = [r for r in bench.rows if not r["ok"]]
    print(f"{len(bench.rows) - len(failed)} of {len(bench.rows)} cases ended as expected; report: {a.report}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
