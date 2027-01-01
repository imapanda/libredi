import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";

/*
 * Certificates for the tests, made when they run: self-signed, for nobody. Node.js reads
 * certificates and does not make them, so this writes the few lines of DER it takes.
 */

const tlv = (tag: number, ...parts: readonly Uint8Array[]): Buffer => {
  const value = Buffer.concat(parts);
  const size = value.length.toString(16);
  const bytes = Buffer.from(size.padStart(size.length + (size.length % 2), "0"), "hex");
  const length =
    value.length < 0x80
      ? Buffer.from([value.length])
      : Buffer.from([0x80 | bytes.length, ...bytes]);
  return Buffer.concat([Buffer.from([tag]), length, value]);
};
const sequence = (...parts: readonly Uint8Array[]) => tlv(0x30, ...parts);
const SHA256_WITH_RSA = sequence(tlv(0x06, Buffer.from("2a864886f70d01010b", "hex")), tlv(0x05));
const time = (at: Date) =>
  tlv(0x18, Buffer.from(at.toISOString().replaceAll(/[-:T]|\.\d{3}/g, ""), "ascii"));

export interface TestCertificate {
  readonly certificate: string;
  readonly privateKey: string;
  readonly key: KeyObject;
  /** In DER, as base64: the other form partners send. */
  readonly der: string;
}

export function testCertificate(
  options: {
    readonly name?: string;
    readonly from?: Date;
    readonly to?: Date;
    readonly bits?: number;
    readonly serial?: number;
  } = {},
): TestCertificate {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: options.bits ?? 2048,
  });
  const day = 86_400_000;
  const name = sequence(
    tlv(
      0x31,
      sequence(
        tlv(0x06, Buffer.from("550403", "hex")),
        tlv(0x0c, Buffer.from(options.name ?? "AS2 TEST ONLY", "utf8")),
      ),
    ),
  );
  const body = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, Buffer.from([options.serial ?? 1])),
    SHA256_WITH_RSA,
    name,
    sequence(
      time(options.from ?? new Date(Date.now() - day)),
      time(options.to ?? new Date(Date.now() + 365 * day)),
    ),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = createSign("sha256").update(body).sign(privateKey);
  const der = sequence(body, SHA256_WITH_RSA, tlv(0x03, Buffer.from([0]), signature));
  const base64 = der.toString("base64");
  return {
    certificate: `-----BEGIN CERTIFICATE-----\n${base64.replaceAll(/(.{64})/g, "$1\n").trim()}\n-----END CERTIFICATE-----\n`,
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    key: privateKey,
    der: base64,
  };
}
