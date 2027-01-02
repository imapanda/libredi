# The independent AS4 station: the Python library `as4` (lxml and cryptography, no Java), an HTTP
# server and a proxy around it.
FROM python:3.13-alpine@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e
COPY requirements.txt /tmp/
RUN pip install --no-cache-dir --no-deps --only-binary :all: --require-hashes -r /tmp/requirements.txt
COPY partner.py /usr/local/bin/
ENTRYPOINT ["python3", "/usr/local/bin/partner.py"]
