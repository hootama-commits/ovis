// Suite 2's channel binding pinned against values worked out apart from the production code: the randomness the
// two ends draw is fixed, and the test rebuilds the handshake from DESIGN 2.4 with the Noise engine that
// packages/crypto/noise-nkhfs.test.ts holds to a straight-line reading of the spec. A constant hash, a missing PC key,
// another label, another prologue or another payload all give another value.
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as curves from "@noble/curves/ed25519.js";
import * as mlKem from "@noble/post-quantum/ml-kem.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";

// Copied before mocking: Bun swaps a mocked module's exports in place, so these names would point at the wrappers.
const real = { curves: { ...curves }, kem: { ...mlKem } };
const realX = real.curves.x25519;
const fixed = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const KEM_SEED = Uint8Array.from({ length: 64 }, (_, i) => i);
const KEM_MESSAGE = fixed(0x07);
// the ephemerals in the order they are drawn: the client's NK one, its suite 2 one, then the PC's suite 2 one
let draws: Uint8Array[] = [];
await mock.module("@noble/curves/ed25519.js", () => ({
  ...real.curves,
  x25519: { ...realX, utils: { ...realX.utils, randomSecretKey: () => {
    const next = draws.shift();
    if (!next) throw new Error("an ephemeral was drawn that the test did not plan");
    return next.slice();
  } } },
}));
await mock.module("@noble/post-quantum/ml-kem.js", () => ({
  ...real.kem,
  ml_kem768: {
    ...real.kem.ml_kem768,
    keygen: (seed?: Uint8Array) => real.kem.ml_kem768.keygen(seed ?? KEM_SEED),
    encapsulate: (publicKey: Uint8Array, message?: Uint8Array) => real.kem.ml_kem768.encapsulate(publicKey, message ?? KEM_MESSAGE),
  },
}));
const { channelBinding, exportPublicKey, openClientSecureChannel, openDaemonSecureChannel } = await import("./relay-e2ee.ts");
const { createNoiseInitiator, createNoiseResponder } = await import("../crypto/vendor/paseo-e2ee/noise/index.ts");
type Transport = import("./relay-e2ee.ts").Transport;
// The test run shares one module registry: put the real modules back for every file that runs after this one.
afterAll(async () => {
  await mock.module("@noble/curves/ed25519.js", () => real.curves);
  await mock.module("@noble/post-quantum/ml-kem.js", () => real.kem);
});
afterEach(() => { draws = []; });

const pc = { secretKey: fixed(0x03), publicKey: realX.getPublicKey(fixed(0x03)) };
const pair = (secretKey: Uint8Array) => ({ secretKey, publicKey: realX.getPublicKey(secretKey) });

/** The binding DESIGN 2.4 gives for these ephemerals, built without secure-channel.ts or relay-e2ee.ts. */
function expectedBinding(nkEphemeral: number, clientEphemeral: number, pcEphemeral: number): Uint8Array {
  const nkMessage1 = createNoiseInitiator({ remoteStatic: pc.publicKey, prologue: utf8ToBytes("paseo-relay-e2ee/1"), ephemeral: pair(fixed(nkEphemeral)) })
    .writeMessage(Uint8Array.of(0x01, 0x01));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, nkMessage1.byteLength);
  const prologue = concatBytes(utf8ToBytes("ovis-relay-e2ee/2"), Uint8Array.of(0x00, 2, 2, 1), length, nkMessage1);
  const client = createNoiseInitiator({ remoteStatic: pc.publicKey, prologue, ephemeral: pair(fixed(clientEphemeral)), pattern: "NKhfs", kemSeed: KEM_SEED });
  const responder = createNoiseResponder({ localStatic: { ...pc, secretKey: pc.secretKey.slice() }, prologue, ephemeral: pair(fixed(pcEphemeral)), pattern: "NKhfs", kemMessage: KEM_MESSAGE });
  responder.readMessage(client.writeMessage(Uint8Array.of(0x02, 0x01)));
  client.readMessage(responder.writeMessage(Uint8Array.of(0x02, 0x01)));
  return sha256(concatBytes(utf8ToBytes("ovis-relay-channel-binding/2"), pc.publicKey, client.handshakeHash()));
}

/** A suite 2 handshake between the real client and PC wrappers, drawing these ephemerals; both ends' bindings. */
async function bindings(nkEphemeral: number, clientEphemeral: number, pcEphemeral: number) {
  draws = [fixed(nkEphemeral), fixed(clientEphemeral), fixed(pcEphemeral)];
  const client: Transport = { onmessage: null, onclose: null, onerror: null,
    send: (data) => { daemon.onmessage?.({ data, isBinary: typeof data !== "string" }); }, close: () => {} };
  const daemon: Transport = { onmessage: null, onclose: null, onerror: null,
    send: (data) => { client.onmessage?.({ data, isBinary: typeof data !== "string" }); }, close: () => {} };
  const opened = Promise.withResolvers<void>();
  const pcChannel = openDaemonSecureChannel(daemon, { daemonKeyPair: { ...pc, secretKey: pc.secretKey.slice() }, suites: () => [2, 1] });
  const phone = await openClientSecureChannel(client, { daemonPublicKeyB64: exportPublicKey(pc.publicKey), hybrid: true, events: { onopen: () => opened.resolve() } });
  await opened.promise;
  const ours = await pcChannel;
  expect([phone.suite(), ours.suite()]).toEqual([2, 2]);
  return { phone: channelBinding(phone), pc: channelBinding(ours) };
}

test("suite 2's channel binding is SHA-256 of its label, the PC's key and the handshake hash, on both ends", async () => {
  const expected = expectedBinding(0x04, 0x01, 0x02);
  expect(await bindings(0x04, 0x01, 0x02)).toEqual({ phone: expected, pc: expected });
});

test("another handshake to the same PC gives another binding", async () => {
  const first = await bindings(0x04, 0x01, 0x02);
  const second = await bindings(0x04, 0x05, 0x02);
  expect(second.phone).toEqual(expectedBinding(0x04, 0x05, 0x02));
  expect(second.phone).not.toEqual(first.phone);
});
