#!/bin/sh
# Starts mendelson on a virtual display, configures it from the environment (SELF, ASYNC,
# COMPRESS, PEER_ID, PEER_URL, SELF_HOST) and the certificates in CERTS (/certs), then runs it.
# The first start lets the program create its databases; it is stopped, Station.java writes
# the partners and keys over JDBC, and the program starts again and reads them.
# The health check is the file .ready, written once the receiver answers.
set -eu
HOME_DIR=${MENDELSON_HOME:-/opt/mendelson}
STATION=${STATION_CLASSES:-/opt/station}
cd "$HOME_DIR"
export DISPLAY=${DISPLAY:-:99}
if [ "$DISPLAY" = ":99" ]; then Xvfb :99 -screen 0 1024x768x24 -nolisten tcp >/dev/null 2>&1 & fi
CP='as2.jar:jetty10/start.jar:jlib/*'
for d in bc caffeine dark db help httpclient jackson jpod ldap lucene mina oshi svg; do CP="$CP:jlib/$d/*"; done
CP="$CP:jetty10/lib/*"
mendelson() { exec java -Xmx512m -Xms64m -cp "$CP" de.mendelson.comm.as2.AS2 -lang en -country US; }
station() { java -Xmx64m -cp "$STATION:jlib/db/hsqldb.jar" Station "$@"; }

rm -f .ready
if [ ! -f .configured ]; then
  mendelson >first-start.log 2>&1 & # exec: $! is the java process, so that kill reaches it
  pid=$!
  station wait
  station setup
  kill "$pid" && wait "$pid" || true
  rm -f mendelson_opensource_AS2.lock # left by the stop; the next start refuses it
  touch .configured
fi
(until curl -s -o /dev/null http://localhost:8080/as2/HttpReceiver; do sleep 1; done
 touch .ready; echo "mendelson $SELF ready") &
mendelson
