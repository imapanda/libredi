# OpenAS2 v4.15.0 built from its tagged commit, as upstream's Dockerfile does: no image is
# published on Docker Hub. Base images pinned by digest.
FROM eclipse-temurin:21-jdk-jammy@sha256:d8f38a1b0dd10ea48bfdd161614157d29ef6154ca86371446dcd54cadcda8faf AS builder
ARG OPENAS2_COMMIT=850389f6540bdd3a76cf2a5a9c24371b1661e732
RUN apt-get update && apt-get install -y --no-install-recommends git unzip && rm -rf /var/lib/apt/lists/*
RUN git init /src && cd /src \
    && git fetch --depth 1 https://github.com/OpenAS2/OpenAs2App.git "$OPENAS2_COMMIT" \
    && git checkout FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$OPENAS2_COMMIT"
WORKDIR /src
RUN ./mvnw -q -B -DskipTests clean package \
    && mkdir Runtime && unzip -q Server/dist/OpenAS2Server-*.zip -d Runtime \
    && cp start-container.sh Runtime/bin/ && chmod 755 Runtime/bin/*.sh \
    && mv Runtime/config Runtime/config_template

FROM eclipse-temurin:21-jre-jammy@sha256:a1f290685211bdddc1bae17d9de360807e6e2c21db84111d9420416786905e9c
ENV OPENAS2_BASE=/opt/openas2 OPENAS2_HOME=/opt/openas2 OPENAS2_TMPDIR=/opt/openas2/temp
COPY --from=builder /src/Runtime/bin ${OPENAS2_BASE}/bin
COPY --from=builder /src/Runtime/lib ${OPENAS2_BASE}/lib
COPY --from=builder /src/Runtime/resources ${OPENAS2_BASE}/resources
COPY --from=builder /src/Runtime/config_template ${OPENAS2_HOME}/config_template
RUN useradd --uid 1000 --gid 0 --home-dir ${OPENAS2_HOME} --no-create-home --shell /usr/sbin/nologin openas2 \
    && mkdir -p ${OPENAS2_BASE}/config ${OPENAS2_BASE}/data ${OPENAS2_BASE}/logs ${OPENAS2_TMPDIR} \
    && chown -R 1000:0 ${OPENAS2_BASE} && chmod -R g=u ${OPENAS2_BASE}
USER 1000
WORKDIR ${OPENAS2_HOME}
ENTRYPOINT ["/opt/openas2/bin/start-container.sh"]
