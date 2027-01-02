/** The ERP format of a flow, for the tests: the worker runs no flow without one (#736). */
export const FORMAT = {
  formatVersion: 1,
  format: "csv",
  files: [
    {
      name: "orders.csv",
      records: [{ name: "order", columns: [{ name: "NO", field: "documentNumber" }] }],
    },
  ],
};
