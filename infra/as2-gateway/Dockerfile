# The AS2 gateway of Libredi: OpenAS2 4.15.0 (GPL-3.0), built from its tagged commit with the patches of
# patches/, and the modules of modules/ that plug it into the folders it shares with the connectors
# (ADR 13, README.md). Upstream publishes no image. The modules and the patches are under
# OpenAS2's licence; nothing of Libredi's services is linked with them.
FROM eclipse-temurin:21.0.13.1_2-jdk-alpine-3.24@sha256:c07bb82e004a166b5d3d63b84ad70e2e822f228505e2e0c0b8dfdc2890d22f13 AS builder
ARG OPENAS2_COMMIT=850389f6540bdd3a76cf2a5a9c24371b1661e732
ARG MAVEN_VERSION=3.9.9
ARG MAVEN_SHA512=a555254d6b53d267965a3404ecb14e53c3827c09c3b94b5678835887ab404556bfaf78dcfe03ba76fa2508649dca8531c74bca4d5846513522404d48e8c4ac8b
RUN apk add --no-cache git unzip \
    && wget -q -O /tmp/maven.tgz "https://repo1.maven.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
    && echo "${MAVEN_SHA512}  /tmp/maven.tgz" | sha512sum -c - \
    && mkdir /opt/maven && tar -xzf /tmp/maven.tgz -C /opt/maven --strip-components 1 && rm /tmp/maven.tgz
RUN git init -q /src && cd /src \
    && git fetch -q --depth 1 https://github.com/OpenAS2/OpenAs2App.git "$OPENAS2_COMMIT" \
    && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$OPENAS2_COMMIT"
WORKDIR /src
COPY patches /patches
RUN git apply --verbose /patches/*.patch
RUN /opt/maven/bin/mvn -q -B -DskipTests clean package \
    && mkdir /runtime && unzip -q Server/dist/OpenAS2Server-*.zip -d /runtime
# Without what the gateway does not run: the REST API, the JMS poller, the tracking database, the
# database tools. What is left is what scripts/scan-image.sh has to watch.
RUN cd /runtime/lib && rm -f \
      netty-* qpid-jms-* proton-j-* jakarta.jms-api-* \
      jersey-* hk2-* grizzly-* aopalliance-* osgi-resource-locator-* jakarta.ws.rs-api-* jakarta.inject-api-* \
      jakarta.validation-api-* jackson-module-* javassist-* \
      h2-* HikariCP-* \
    && ls
COPY modules /modules
COPY configuration /configuration
RUN mkdir -p /out/modules /out/configuration \
    && javac -Xlint:all,-serial,-path -Werror -d /out/modules -cp "/runtime/lib/*" $(find /modules -name '*.java') \
    && javac -Xlint:all -Werror -d /out/configuration /configuration/Configuration.java

FROM eclipse-temurin:21.0.13.1_2-jre-alpine-3.24@sha256:5d7689f47d670aca766b9503a70bccc2d73b4eb9221ae8f714ae958313c4ce70
LABEL org.opencontainers.image.source="https://github.com/imapanda/libredi" \
      org.opencontainers.image.licenses="GPL-3.0-only" \
      org.opencontainers.image.description="AS2 gateway of Libredi, OpenAS2 4.15.0"
RUN apk upgrade --no-cache
COPY --from=builder /runtime/lib /opt/openas2/lib
COPY --from=builder /src/LICENSE.txt /opt/openas2/LICENSE.txt
COPY --from=builder /out /opt/openas2
COPY config /opt/openas2/config
COPY entrypoint.sh /opt/openas2/entrypoint.sh
USER 1000
EXPOSE 10080 10081
STOPSIGNAL SIGTERM
# The health check module asks every other one, the two receivers included; the gateway waits for its
# first configuration before it listens.
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 \
  CMD ["wget", "--quiet", "--spider", "http://127.0.0.1:10099/healthcheck"]
ENTRYPOINT ["/opt/openas2/entrypoint.sh"]
