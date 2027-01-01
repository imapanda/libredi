#!/bin/sh
# GOSLOW sends the 50 MB file to OpenAS2 through the 5 MB/s proxy; after DELAY seconds
# OpenAS2 is stopped with SIGNAL and started again. Reports what the sender saw and what
# OpenAS2 kept (inbox, temp, error folders).
#   restart-inbound.sh SIGNAL DELAY
set -u
cd "$(dirname "$0")/.." || exit 1
sig=$1 delay=$2
before=$(find run/oas2-data/GOSLOW-LIBREDI run/oas2-data/inbox run/oas2-data/temp -type f 2>/dev/null | wc -l)
docker compose exec -T tools curl -sS -X POST "http://goslow:8082/send?partner=LIBREDI&file=/files/50mb.bin" > run/inbound.out &
sleep "$delay"
if [ "$sig" = KILL ]; then docker compose kill -s KILL oas2 >/dev/null 2>&1; docker compose start oas2 >/dev/null 2>&1
else docker compose restart oas2 >/dev/null 2>&1; fi
echo "restarted ($sig) after ${delay}s"
wait
echo "-- sender: $(cat run/inbound.out)"
sleep 20
after=$(find run/oas2-data/GOSLOW-LIBREDI run/oas2-data/inbox run/oas2-data/temp -type f 2>/dev/null | wc -l)
echo "-- files kept by OpenAS2 for GOSLOW, inbox errors and temp: before $before, after $after"
find run/oas2-data/GOSLOW-LIBREDI run/oas2-data/inbox run/oas2-data/temp -type f -newer run/inbound.out 2>/dev/null | head
