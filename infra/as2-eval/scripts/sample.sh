#!/bin/sh
# Samples CPU and memory of OpenAS2 every second until the file named by $1 disappears.
while [ -e "$1" ]; do
  docker stats --no-stream --format '{{.CPUPerc}} {{.MemUsage}}' libredi-as2-eval-oas2-1 | sed "s/^/$(date +%T) /"
done
