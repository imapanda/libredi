# mendelson opensource AS2 1.1 b69 (GPL-2.0, community edition) as a test station for the AS2
# bench. Built locally for the tests only, never published. The program is run unmodified;
# Station.java (ours) only talks to its HSQLDB over JDBC. Base images pinned by digest.
FROM eclipse-temurin:21-jdk-jammy@sha256:d8f38a1b0dd10ea48bfdd161614157d29ef6154ca86371446dcd54cadcda8faf AS build
ARG MENDELSON_URL=https://downloads.sourceforge.net/project/mec-as2/install_mendelson_opensource_as2_1.1b69.zip
ARG MENDELSON_SHA256=2a739c2256360abce4664b70b000e0c7f09a982c28c0aeee64c6eddfba294ddf
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 3 -o /tmp/mec.zip "$MENDELSON_URL" \
    && echo "$MENDELSON_SHA256  /tmp/mec.zip" | sha256sum -c - \
    && unzip -q /tmp/mec.zip -d /opt/mendelson && rm /tmp/mec.zip \
    && rm -rf /opt/mendelson/as2help /opt/mendelson/doc
COPY Station.java /src/Station.java
RUN mkdir /opt/station && javac -d /opt/station /src/Station.java

FROM eclipse-temurin:21-jre-jammy@sha256:a1f290685211bdddc1bae17d9de360807e6e2c21db84111d9420416786905e9c
# mendelson starts a Swing window in the same process as the server: a virtual display.
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb curl fontconfig fonts-dejavu-core libxtst6 libxi6 libxrender1 libfreetype6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/mendelson /opt/mendelson
COPY --from=build /opt/station /opt/station
COPY entrypoint.sh station-send station-received /usr/local/bin/
RUN useradd --uid 1000 --gid 0 --home-dir /opt/mendelson --no-create-home --shell /usr/sbin/nologin mendelson \
    && chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/station-send /usr/local/bin/station-received \
    && chown -R 1000:0 /opt/mendelson && chmod -R g=u /opt/mendelson
USER 1000
WORKDIR /opt/mendelson
ENV SELF=MENDELSON ASYNC=0 COMPRESS=0 PEER_ID=LIBREDI PEER_URL=http://as2-gateway:10080
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=30 CMD test -f /opt/mendelson/.ready
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
