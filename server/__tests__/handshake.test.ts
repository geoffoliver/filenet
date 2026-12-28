import {
  createHello,
  createHelloAck,
  decodeMessage,
  encodeMessage,
  finalizeHandshake,
  processHelloAck,
} from '../handshake';
import { decrypt, deriveSessionKey, encrypt, generateEphemeralKeypair, sign } from '../crypto';
import { describe, expect, it, spyOn } from 'bun:test';
import crypto from 'node:crypto';
import { generateIdentity } from '../identity';

describe('createHello', () => {
  it('produces a valid hello message', () => {
    const identity = generateIdentity();
    const ephemeral = generateEphemeralKeypair();
    const hello = createHello(identity, ephemeral);

    expect(hello.type).toBe('hello');
    expect(hello.nodeId).toBe(identity.nodeId);
    expect(hello.publicKey).toBeTypeOf('string');
    expect(hello.ephemeralKey).toBeTypeOf('string');
    expect(hello.nonce).toBeTypeOf('string');
    expect(Buffer.from(hello.nonce, 'base64').length).toBe(32);
  });

  it('produces a unique nonce each call', () => {
    const identity = generateIdentity();
    const ephemeral = generateEphemeralKeypair();
    const a = createHello(identity, ephemeral);
    const b = createHello(identity, ephemeral);
    expect(a.nonce).not.toBe(b.nonce);
  });
});

describe('createHelloAck', () => {
  it("signs the exchange with the receiver's identity key", () => {
    const initiator = generateIdentity();
    const receiver = generateIdentity();
    const initEph = generateEphemeralKeypair();
    const hello = createHello(initiator, initEph);

    const { ack } = createHelloAck(receiver, hello);

    expect(ack.type).toBe('hello-ack');
    expect(ack.nodeId).toBe(receiver.nodeId);
    expect(ack.signature).toBeTypeOf('string');
    expect(() => processHelloAck(initiator, initEph, hello, ack)).not.toThrow();
  });
});

describe('full handshake', () => {
  it('both sides derive the same session key', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const aliceEph = generateEphemeralKeypair();

    const hello = createHello(alice, aliceEph);
    const { ack, ephemeral: bobEph } = createHelloAck(bob, hello);

    const { sessionKey: aliceKey, ready } = processHelloAck(alice, aliceEph, hello, ack);

    const bobKey = finalizeHandshake(bob, bobEph, hello, ack, alice.publicKey, ready);

    expect(aliceKey.toString('hex')).toBe(bobKey.toString('hex'));
    expect(aliceKey.length).toBe(32);
  });

  it('rejects a tampered hello-ack signature', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const aliceEph = generateEphemeralKeypair();

    const hello = createHello(alice, aliceEph);
    const { ack } = createHelloAck(bob, hello);

    const tampered = { ...ack, signature: Buffer.alloc(64).toString('base64') };

    expect(() => processHelloAck(alice, aliceEph, hello, tampered)).toThrow();
  });

  it('rejects hello-ack with a nodeId that does not match its public key', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const eve = generateIdentity();
    const aliceEph = generateEphemeralKeypair();

    const hello = createHello(alice, aliceEph);
    const { ack } = createHelloAck(bob, hello);
    const tampered = { ...ack, nodeId: eve.nodeId };

    expect(() => processHelloAck(alice, aliceEph, hello, tampered)).toThrow();
  });

  it('rejects a hello with a nodeId that does not match its public key', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const eve = generateIdentity();
    const aliceEph = generateEphemeralKeypair();

    const hello = createHello(alice, aliceEph);
    const tamperedHello = { ...hello, nodeId: eve.nodeId };
    const { ack, ephemeral: bobEph } = createHelloAck(bob, tamperedHello);
    const { ready } = processHelloAck(alice, aliceEph, tamperedHello, ack);

    expect(() =>
      finalizeHandshake(bob, bobEph, tamperedHello, ack, alice.publicKey, ready),
    ).toThrow();
  });

  it('rejects a ready message with a bad signature', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const eve = generateIdentity(); // impersonator
    const aliceEph = generateEphemeralKeypair();

    const hello = createHello(alice, aliceEph);
    const { ack, ephemeral: bobEph } = createHelloAck(bob, hello);
    const { ready } = processHelloAck(alice, aliceEph, hello, ack);

    expect(() => finalizeHandshake(bob, bobEph, hello, ack, eve.publicKey, ready)).toThrow();
  });
});

// An on-path attacker (Mallory) relays the handshake without holding either identity key.
describe('man-in-the-middle resistance', () => {
  function saltFor(hello: { nonce: string }, ack: { nonce: string }): Buffer {
    return Buffer.concat([Buffer.from(hello.nonce, 'base64'), Buffer.from(ack.nonce, 'base64')]);
  }

  it('initiator rejects a hello-ack whose ephemeral key was swapped', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const aliceEph = generateEphemeralKeypair();
    const malloryEph = generateEphemeralKeypair();

    const hello = createHello(alice, aliceEph);
    const { ack } = createHelloAck(bob, hello);
    const swapped = { ...ack, ephemeralKey: malloryEph.publicKey.toString('base64') };

    expect(() => processHelloAck(alice, aliceEph, hello, swapped)).toThrow(
      'Invalid hello-ack signature',
    );
  });

  it.each(['nodeId', 'publicKey', 'ephemeralKey', 'nonce'] as const)(
    'initiator rejects a hello-ack signed over a hello with a different %s',
    (field) => {
      const alice = generateIdentity();
      const bob = generateIdentity();
      const aliceEph = generateEphemeralKeypair();
      const other = createHello(generateIdentity(), generateEphemeralKeypair());

      const hello = createHello(alice, aliceEph);
      const { ack } = createHelloAck(bob, { ...hello, [field]: other[field] });

      expect(() => processHelloAck(alice, aliceEph, hello, ack)).toThrow(
        'Invalid hello-ack signature',
      );
    },
  );

  it('receiver rejects a ready relayed from a session with swapped ephemeral keys', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const aliceEph = generateEphemeralKeypair();
    const malloryEph = generateEphemeralKeypair();

    // Mallory swaps the ephemeral key in Alice's hello, so she shares a session key with Bob.
    const hello = createHello(alice, aliceEph);
    const swappedHello = { ...hello, ephemeralKey: malloryEph.publicKey.toString('base64') };

    // Pin Bob's nonce so both exchanges share nonces and differ only in their ephemeral keys.
    const nonceSpy = spyOn(crypto, 'randomBytes').mockImplementation((() =>
      Buffer.alloc(32, 7)) as unknown as typeof crypto.randomBytes);
    const { ack, ephemeral: bobEph } = createHelloAck(bob, swappedHello);
    const { ack: ackForAlice } = createHelloAck(bob, hello);
    nonceSpy.mockRestore();
    expect(ackForAlice.nonce).toBe(ack.nonce);

    // The ready Alice would send for the hello she actually sent. Its signature is genuine.
    const { sessionKey, ready } = processHelloAck(alice, aliceEph, hello, ackForAlice);
    const malloryBobKey = deriveSessionKey(
      malloryEph.privateKey,
      Buffer.from(ack.ephemeralKey, 'base64'),
      saltFor(swappedHello, ack),
    );
    const relayed = encrypt(decrypt(ready, sessionKey), malloryBobKey);

    expect(() =>
      finalizeHandshake(bob, bobEph, swappedHello, ack, alice.publicKey, relayed),
    ).toThrow('Invalid ready signature');
  });

  it("receiver rejects a hello-ack signature replayed as the initiator's ready", () => {
    // Same identity on both ends isolates the role: only the role label tells them apart.
    const bob = generateIdentity();
    const eph = generateEphemeralKeypair();
    const hello = createHello(bob, eph);
    const { ack, ephemeral: bobEph } = createHelloAck(bob, hello);
    const { sessionKey } = processHelloAck(bob, eph, hello, ack);
    const reflected = encrypt(
      Buffer.from(JSON.stringify({ type: 'ready', signature: ack.signature })),
      sessionKey,
    );

    expect(() => finalizeHandshake(bob, bobEph, hello, ack, bob.publicKey, reflected)).toThrow(
      'Invalid ready signature',
    );
  });

  it('rejects legacy signatures that cover only the nonces', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const aliceEph = generateEphemeralKeypair();
    const hello = createHello(alice, aliceEph);
    const { ack } = createHelloAck(bob, hello);
    const legacy = {
      ...ack,
      signature: sign(saltFor(hello, ack), bob.privateKey).toString('base64'),
    };

    expect(() => processHelloAck(alice, aliceEph, hello, legacy)).toThrow(
      'Invalid hello-ack signature',
    );
  });
});

describe('encodeMessage / decodeMessage', () => {
  it('round-trips a wire message', () => {
    const msg = { type: 'encrypted' as const, payload: 'abc123' };
    const encoded = encodeMessage(msg);
    const decoded = decodeMessage(encoded);
    expect(decoded).toEqual(msg);
  });
});
