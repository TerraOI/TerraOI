// Test helper for owner-db.test.mjs and .claude/skills/verify-terraoi: throwaway certificates and a fake Postgres server that speaks TLS.
// Keys and certificates are made in memory on each run, so no key is ever in the repository. Node has no
// call that signs a certificate, so the few DER structures an X.509 v3 certificate needs are built here.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  // DER wants the shortest length form. OpenSSL accepts a longer one; Chrome refuses the certificate.
  const size = Buffer.from(
    body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff],
  );
  return Buffer.concat([Buffer.from([tag]), size, body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (...bytes) => der(0x06, Buffer.from(bytes));
const TRUE = der(0x01, Buffer.from([0xff]));
const ECDSA_SHA256 = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
const nameOf = (cn) => seq(der(0x31, seq(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(cn)))));
const utcTime = (date) => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));
const DAY = 86_400_000;

/** Postgres's ErrorResponse for a failed login, so a client that got as far as logging in stops there. */
const LOGIN_FAILED = (() => {
  const fields = Buffer.from("SFATAL\0C28P01\0Mpassword authentication failed\0\0");
  const size = Buffer.alloc(4);
  size.writeInt32BE(fields.length + 4);
  return Buffer.concat([Buffer.from("E"), size, fields]);
})();

/** A certificate for `cn`. Without `issuer` it signs itself; `ca` marks it as an authority. */
function certificate({ cn, issuer, ca = false }) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signer = issuer ?? { cn, privateKey };
  const extension = ca
    ? seq(oid(0x55, 0x1d, 0x13), TRUE, der(0x04, seq(TRUE)))
    : seq(oid(0x55, 0x1d, 0x11), der(0x04, seq(der(0x82, Buffer.from(cn)))));
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    ECDSA_SHA256,
    nameOf(signer.cn),
    seq(utcTime(new Date(Date.now() - DAY)), utcTime(new Date(Date.now() + DAY))),
    nameOf(cn),
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(extension)),
  );
  const signature = sign("sha256", body, signer.privateKey);
  const raw = seq(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
  const cert = `-----BEGIN CERTIFICATE-----\n${raw.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  return { cn, cert, privateKey, key: privateKey.export({ type: "pkcs8", format: "pem" }) };
}

export const authority = (cn) => certificate({ cn, ca: true });
export const serverCertificate = (cn, issuer) => certificate({ cn, issuer });

/**
 * Answers a Postgres SSLRequest and then a TLS handshake with `identity`, or refuses TLS when it is null.
 * `received` collects every byte the client sends after its SSLRequest, outside or inside TLS: the
 * startup message, which names the user, is the first thing a login sends. It answers that with a refusal.
 */
export async function fakePostgres(identity) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write(identity ? "S" : "N");
      const inner = identity
        ? new tls.TLSSocket(socket, { isServer: true, key: identity.key, cert: identity.cert })
        : socket;
      inner.on("error", () => {});
      inner.on("data", (bytes) => {
        received.push(bytes);
        inner.end(LOGIN_FAILED);
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    received: () => Buffer.concat(received).toString("latin1"),
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
