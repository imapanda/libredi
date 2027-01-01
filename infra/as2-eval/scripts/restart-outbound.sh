#!/bin/sh
# OpenAS2 sends FILE to GOSLOW through the 5 MB/s proxy; after DELAY seconds, OpenAS2 is
# stopped with SIGNAL (TERM: docker compose restart; KILL: killed), then started again.
# Reports how many times GOSLOW received the file, under which Message-IDs, and what
# OpenAS2 says about it.
#   restart-outbound.sh NAME SIGNAL DELAY WAIT
set -u
cd "$(dirname "$0")/.." || exit 1
name=$1 sig=$2 delay=$3 wait=${4:-120}
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cp run/files/50mb.bin "run/oas2-data/outbox/GOSLOW/$name"
sleep "$delay"
if [ "$sig" = KILL ]; then docker compose kill -s KILL oas2 >/dev/null 2>&1; docker compose start oas2 >/dev/null 2>&1
else docker compose restart oas2 >/dev/null 2>&1; fi
echo "restarted ($sig) after ${delay}s at $(date +%T)"
sleep "$wait"
echo "-- received by GOSLOW (requests, deliveries):"
docker compose logs --no-log-prefix --since "$since" goslow 2>&1 | grep -F "$name" | sed -E 's/.*"event":"([a-z]+)".*"messageId":"([^"]*)".*/\1 \2/' | sort | uniq -c
echo "-- in OpenAS2's outbox, error and resend folders:"
find run/oas2-data/outbox/GOSLOW run/oas2-data/outbox/error run/oas2-data/resend -name "*$name*" 2>/dev/null
ls run/oas2-data/resend 2>/dev/null | head
echo "-- OpenAS2:"
docker compose logs --no-log-prefix --since "$since" oas2 2>&1 | grep -F "$name" | grep -iE 'responded with MDN|error|exception|resend|retry|pending|Connecting' | cut -c1-200 | head -20
