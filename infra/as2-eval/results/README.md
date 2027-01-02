# Results

- [`matrix.md`](matrix.md): the last full run of the matrix, with the four stations. It was made on
  the development machine with the programs of the images, each station in a network of its own,
  outside Docker; the CI runs the images themselves, with three stations.
- The other files are the measurements of 2026-12-04, on OpenAS2 4.15.0 as upstream ships it, that
  [ADR 13](../../../docs/adr/0013-as2-gateway.md) reports: memory and CPU at rest and under load,
  50 MB transfers, a stop in the middle of a transfer, the scan of the image. The scripts that made
  them are in the history of this folder; the matrix now does the restarts.
