#!/bin/sh
# Runs the whole evaluation of OpenAS2 (docs/adr/0013-as2-gateway.md) and writes its
# results under results/. Needs Docker, about 2 GB of disk, and run/bin/as2-partner
# (README.md). On a shared machine, run it under the heavy-work lock:
#   flock /home/ubuntu/.cache/libredi/heavy.lock sh scripts/run-all.sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p results
docker compose build
sh scripts/setup.sh
docker compose up -d
sleep 25
exec_tools() { docker compose exec -T tools "$@"; }

echo "== interoperability"
for z in 0 1; do for m in sync async; do exec_tools sh /scripts/openssl-send.sh /files/order.edi "$z" "$m"; done; done
for s in gosync gosyncz goasync goasyncz; do
  a=0 z=0
  case $s in *async*) a=1 ;; esac
  case $s in *z) z=1 ;; esac
  exec_tools curl -sS -X POST "http://$s:8082/send?partner=LIBREDI&file=/files/order.edi&async=$a&compress=$z"
done
for s in GOSYNC GOSYNCZ GOASYNC GOASYNCZ OPENSSL; do cp run/files/order.edi "run/oas2-data/outbox/$s/order-$s.edi"; done
cp run/files/1mb.bin run/oas2-data/outbox/OPENSSL/
sleep 15
exec_tools sh /scripts/openssl-check.sh
for s in gosync gosyncz goasync goasyncz; do
  docker compose logs --no-log-prefix "$s" | grep -c '"event":"delivered".*"filename":"order-' | sed "s/^/$s delivered: /"
done

echo "== security"
exec_tools sh /scripts/openssl-negative.sh
id="<dup-$(date +%s)@openssl.test>"
exec_tools sh /scripts/openssl-send.sh /files/order.edi 0 sync "$id"
exec_tools sh /scripts/openssl-send.sh /files/order.edi 0 sync "$id"

echo "== resources at rest"
docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' libredi-as2-eval-oas2-1 | tee results/idle.txt

echo "== 50 MB"
exec_tools curl -sS -X POST "http://gosync:8082/send?partner=LIBREDI&file=/files/50mb.bin"
exec_tools curl -sS -X POST "http://goasyncz:8082/send?partner=LIBREDI&file=/files/50mb.bin&async=1&compress=1"
exec_tools sh /scripts/openssl-send.sh /files/50mb.bin 0 sync
cp run/files/50mb.bin run/oas2-data/outbox/GOSYNC/50mb-out.bin
sleep 20

echo "== restarts"
sh scripts/restart-outbound.sh restart-term.bin TERM 4 60 | tee results/restart-outbound-term.txt
sleep 20
sh scripts/restart-outbound.sh restart-kill.bin KILL 4 120 | tee results/restart-outbound-kill.txt
sh scripts/restart-inbound.sh TERM 4 | tee results/restart-inbound-term.txt
sleep 15
sh scripts/restart-inbound.sh KILL 4 | tee results/restart-inbound-kill.txt

echo "== resources after the tests"
docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' libredi-as2-eval-oas2-1 | tee results/idle-after.txt

docker compose down -v --rmi local
