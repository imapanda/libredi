# AS2 test station on phase2 6.3.2 (https://github.com/phax/phase2, BSD-2 or Apache-2.0), to test
# interoperability with OpenAS2 in the bench of infra/as2-eval. Test tool only. Base images
# pinned by digest, Maven by version and SHA-512 (from Maven Central).
FROM eclipse-temurin:21-jdk-jammy@sha256:d8f38a1b0dd10ea48bfdd161614157d29ef6154ca86371446dcd54cadcda8faf AS build
ARG MAVEN_VERSION=3.9.9
ARG MAVEN_SHA512=a555254d6b53d267965a3404ecb14e53c3827c09c3b94b5678835887ab404556bfaf78dcfe03ba76fa2508649dca8531c74bca4d5846513522404d48e8c4ac8b
RUN curl -fsSL -o /tmp/maven.tgz \
      "https://repo1.maven.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
    && echo "${MAVEN_SHA512}  /tmp/maven.tgz" | sha512sum -c - \
    && tar -xzf /tmp/maven.tgz -C /opt && ln -s "/opt/apache-maven-${MAVEN_VERSION}/bin/mvn" /usr/local/bin/mvn \
    && rm /tmp/maven.tgz
WORKDIR /src
COPY pom.xml .
COPY src src
RUN mvn -q -B -DskipTests package

FROM eclipse-temurin:21-jre-jammy@sha256:a1f290685211bdddc1bae17d9de360807e6e2c21db84111d9420416786905e9c
RUN useradd --uid 1000 --gid 0 --home-dir /app --no-create-home --shell /usr/sbin/nologin phase2 \
    && mkdir -p /app /data/in && chown -R 1000:0 /data && chmod -R g=u /data
COPY --from=build /src/target/station.jar /app/station.jar
COPY --from=build /src/target/lib /app/lib
USER 1000
WORKDIR /app
EXPOSE 8080 8081 8082
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=70", "-cp", "/app/station.jar:/app/lib/*", "org.libredi.as2eval.Station"]
