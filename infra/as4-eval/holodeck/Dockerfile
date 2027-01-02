# Holodeck B2B 8.1.1, from the distribution its project publishes on GitHub, checked against
# its SHA-256: no image is published upstream. Base images pinned by digest.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS dist
ADD --checksum=sha256:a63355fc02dab653102f47769ecf877d6619779f9dfca6bff3539b42b3fabc02 \
  https://github.com/holodeck-b2b/Holodeck-B2B/releases/download/v8.1.1/holodeckb2b-distribution-8.1.1.zip /hb2b.zip
RUN unzip -q /hb2b.zip -d / && mv /holodeckb2b-8.1.1 /holodeckb2b \
    && rm -rf /holodeckb2b/examples && chmod 755 /holodeckb2b/bin/*.sh

FROM eclipse-temurin:17-jre-jammy@sha256:5a08413e590b6e5a47435cd77447bd965c76317a627dcc9b8239a43db5bde096
COPY --from=dist --chown=1000:0 /holodeckb2b /opt/holodeckb2b
COPY --chown=1000:0 workers.xml log4j2.xml /opt/holodeckb2b/conf/
RUN mkdir -p /opt/holodeckb2b/logs && chown 1000:0 /opt/holodeckb2b /opt/holodeckb2b/logs
ENV HB2B_HOME=/opt/holodeckb2b
USER 1000
WORKDIR /opt/holodeckb2b
# startServer.sh replaces itself with the JVM, which therefore receives SIGTERM.
ENTRYPOINT ["/opt/holodeckb2b/bin/startServer.sh"]
