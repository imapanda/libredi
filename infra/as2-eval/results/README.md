# Results

- [`matrix.md`](matrix.md): the last full run of the matrix, with the four stations. It was made on
  the development machine with the programs of the images, each station in a network of its own,
  outside Docker. The images themselves ran there the same day, with the four stations: 108 of 109
  cases, without a restart of the gateway. The last one was a matter of time: mendelson took 187
  seconds to read a 50 MB file and sign its receipt, on a machine under a load of 60, and the matrix
  waited for 100 (300 since, with mendelson). The CI runs the images with the three other stations.
- The other files are the measurements of 2026-12-04, on OpenAS2 4.15.0 as upstream ships it, that
  [ADR 13](../../../docs/adr/0013-as2-gateway.md) reports: memory and CPU at rest and under load,
  50 MB transfers, a stop in the middle of a transfer, the scan of the image. The scripts that made
  them are in the history of this folder; the matrix now does the restarts.
