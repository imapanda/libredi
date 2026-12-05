/*
 * What the console says about the licences of Libredi and of the third-party software it offers
 * to remote users. SFTPGo's additional terms (AGPL v3.0, sections 7.3(b) and 13.1) ask for a clear
 * attribution, no implied endorsement, and a prominent link to the source of the version in use
 * for every remote user (docs/sftp-gateway.md). The version below must be the tag of the image in
 * compose.yaml: licences.test.ts checks it.
 */

/** The SFTPGo version of the image of the `sftp-gateway` service. */
export const SFTPGO_VERSION = "v2.7.6";
/** The Corresponding Source of that version, in SFTPGo's own repository. */
export const SFTPGO_SOURCE = `https://github.com/drakkan/sftpgo/tree/${SFTPGO_VERSION}`;
export const SFTPGO_LICENCE = `https://github.com/drakkan/sftpgo/blob/${SFTPGO_VERSION}/LICENSE`;
export const SFTPGO_NOTICE = `https://github.com/drakkan/sftpgo/blob/${SFTPGO_VERSION}/NOTICE`;

/** The source of Libredi (AGPL-3.0-only): a deployment that changes it links its own. */
export const LIBREDI_SOURCE = "https://github.com/imapanda/libredi";
export const LIBREDI_LICENCE = `${LIBREDI_SOURCE}/blob/main/LICENSE`;
