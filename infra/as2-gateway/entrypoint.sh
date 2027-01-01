#!/bin/sh
# Starts OpenAS2 with the partners and the certificates the connectors wrote, and hands it each new
# version of them while it runs, without a restart.
#
# The connectors write a folder for each version, then its name in `current`:
#   /run/as2/current                       the name of the version to use
#   /run/as2/<version>/partnerships.xml
#   /run/as2/<version>/certificates/       <alias>.pem, and <alias>.key for our own
# An alias never changes its certificate. OpenAS2 looks at its two files every 5 seconds, each on its
# own: the keystore is replaced first, and the partnerships that name it once it was read.
set -eu
umask 077
source=${AS2_CONFIG_DIR:-/run/as2}
work=/tmp/as2
home=/opt/openas2
mkdir -p "$work"
AS2_KEYSTORE_PASSWORD=$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')
export AS2_KEYSTORE_PASSWORD
max_bytes=${AS2_MAX_BYTES:-104857600}
# AS2_SENDS=false: a replica that only receives. One replica sends, any number receive.
sends=${AS2_SENDS:-true}
cat > "$work/openas2.properties" <<PROPERTIES
as2_keystore_password=$AS2_KEYSTORE_PASSWORD
as2_mdn_response_max_wait_seconds=${AS2_RECEIPT_WAIT_SECONDS:-3600}
resend_seconds=${AS2_RESEND_SECONDS:-30}
sends=$sends
partnershipPollersDisabled=$([ "$sends" = true ] && echo false || echo true)
PROPERTIES
used=""

log() { printf '{"level":"%s","message":"%s"}\n' "$1" "$2"; }

# hand_over WAIT: takes the current version when it is a new one; WAIT seconds between its two files.
hand_over() {
  version=$(cat "$source/current" 2>/dev/null) || return 1
  [ "$version" != "$used" ] || return 0
  [ -f "$source/$version/partnerships.xml" ] || return 1
  java -Xmx48m -cp "$home/keystore" KeystoreBuilder "$source/$version/certificates" "$work/certificates.p12" || return 1
  sleep "$1"
  cp "$source/$version/partnerships.xml" "$work/.partnerships"
  mv "$work/.partnerships" "$work/partnerships.xml"
  used=$version
  log INFO "configuration $version handed over"
}

log INFO "waiting for the configuration of the connectors"
until hand_over 0; do sleep 2; done
while sleep 5; do hand_over 12 || log ERROR "the configuration could not be handed over, tried again"; done &

# A heap full is a container that starts again, not a gateway that half works. Objects are read back
# from its own state folder only (messages waiting for a receipt), and only of the classes they hold.
exec java -Xms32m "-Xmx${AS2_HEAP:-512m}" -XX:+ExitOnOutOfMemoryError \
  "-Das2.max_body_bytes=$max_bytes" "-Das2.max_expanded_bytes=$max_bytes" \
  "-Djdk.serialFilter=org.openas2.**;java.lang.*;java.util.*;java.net.*;maxdepth=20;!*" \
  -Dopenas2.config.file="$home/config/config.xml" -Dopenas2.properties.file="$work/openas2.properties" \
  -cp "$home/config:$home/modules:$home/lib/*" org.openas2.app.OpenAS2Server
