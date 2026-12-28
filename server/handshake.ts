import crypto from 'crypto';

import type { HelloAckMessage, HelloMessage, InnerMessage, WireMessage } from './types';
import {
  decrypt,
  deriveSessionKey,
  encrypt,
  generateEphemeralKeypair,
  sign,
  verify,
} from './crypto';
import type { Identity } from './identity';

type EphemeralKeypair = ReturnType<typeof generateEphemeralKeypair>;

export { generateEphemeralKeypair };

function verifyNodeId(nodeId: string, publicKeyBase64: string): void {
  const expected = crypto
    .createHash('sha256')
    .update(Buffer.from(publicKeyBase64, 'base64'))
    .digest('hex')
    .slice(0, 32);
  if (nodeId !== expected) throw new Error('nodeId does not match public key');
}

type HandshakeRole = 'initiator' | 'receiver';

/**
 * The bytes each side signs to prove its identity. Covers every handshake field, most importantly
 * both ephemeral keys: signing only the nonces would let an on-path attacker substitute its own
 * ephemeral keys and read the session. The role stops one side's signature being reflected back
 * as the other's. JSON-encoding an array of strings keeps field boundaries unambiguous.
 */
function handshakeTranscript(
  role: HandshakeRole,
  hello: HelloMessage,
  ack: Omit<HelloAckMessage, 'signature'>,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      'filenet-handshake-v2',
      role,
      hello.nodeId,
      hello.publicKey,
      hello.ephemeralKey,
      hello.nonce,
      ack.nodeId,
      ack.publicKey,
      ack.ephemeralKey,
      ack.nonce,
    ]),
  );
}

export function createHello(identity: Identity, ephemeral: EphemeralKeypair): HelloMessage {
  return {
    type: 'hello',
    nodeId: identity.nodeId,
    publicKey: identity.publicKey.toString('base64'),
    ephemeralKey: ephemeral.publicKey.toString('base64'),
    nonce: crypto.randomBytes(32).toString('base64'),
  };
}

export function createHelloAck(
  identity: Identity,
  hello: HelloMessage,
): { ack: HelloAckMessage; ephemeral: EphemeralKeypair } {
  const ephemeral = generateEphemeralKeypair();
  const unsigned: Omit<HelloAckMessage, 'signature'> = {
    type: 'hello-ack',
    nodeId: identity.nodeId,
    publicKey: identity.publicKey.toString('base64'),
    ephemeralKey: ephemeral.publicKey.toString('base64'),
    nonce: crypto.randomBytes(32).toString('base64'),
  };
  const signature = sign(handshakeTranscript('receiver', hello, unsigned), identity.privateKey);
  return { ack: { ...unsigned, signature: signature.toString('base64') }, ephemeral };
}

export function processHelloAck(
  identity: Identity,
  myEphemeral: EphemeralKeypair,
  hello: HelloMessage,
  ack: HelloAckMessage,
): { sessionKey: Buffer; ready: Buffer } {
  verifyNodeId(ack.nodeId, ack.publicKey);

  const receiverPubKey = Buffer.from(ack.publicKey, 'base64');
  const receiverTranscript = handshakeTranscript('receiver', hello, ack);
  if (!verify(receiverTranscript, Buffer.from(ack.signature, 'base64'), receiverPubKey)) {
    throw new Error(
      'Invalid hello-ack signature (the peer may be running an older Filenet version)',
    );
  }

  const salt = Buffer.concat([
    Buffer.from(hello.nonce, 'base64'),
    Buffer.from(ack.nonce, 'base64'),
  ]);
  const sessionKey = deriveSessionKey(
    myEphemeral.privateKey,
    Buffer.from(ack.ephemeralKey, 'base64'),
    salt,
  );

  const readyPayload: InnerMessage = {
    type: 'ready',
    signature: sign(handshakeTranscript('initiator', hello, ack), identity.privateKey).toString(
      'base64',
    ),
  };
  const ready = encrypt(Buffer.from(JSON.stringify(readyPayload)), sessionKey);

  return { sessionKey, ready };
}

export function finalizeHandshake(
  identity: Identity,
  myEphemeral: EphemeralKeypair,
  hello: HelloMessage,
  ack: HelloAckMessage,
  initiatorPublicKey: Buffer,
  encryptedReady: Buffer,
): Buffer {
  verifyNodeId(hello.nodeId, hello.publicKey);

  const salt = Buffer.concat([
    Buffer.from(hello.nonce, 'base64'),
    Buffer.from(ack.nonce, 'base64'),
  ]);
  const sessionKey = deriveSessionKey(
    myEphemeral.privateKey,
    Buffer.from(hello.ephemeralKey, 'base64'),
    salt,
  );

  const readyJson = decrypt(encryptedReady, sessionKey);
  const ready = JSON.parse(readyJson.toString()) as InnerMessage;
  if (ready.type !== 'ready') throw new Error('Expected ready message');

  const initiatorTranscript = handshakeTranscript('initiator', hello, ack);
  if (!verify(initiatorTranscript, Buffer.from(ready.signature, 'base64'), initiatorPublicKey)) {
    throw new Error('Invalid ready signature — initiator identity check failed');
  }

  return sessionKey;
}

export function encodeMessage(msg: WireMessage): string {
  return JSON.stringify(msg);
}

export function decodeMessage(raw: string | Buffer): WireMessage {
  return JSON.parse(typeof raw === 'string' ? raw : raw.toString());
}

export function encryptMessage(msg: InnerMessage, sessionKey: Buffer): WireMessage {
  const payload = encrypt(Buffer.from(JSON.stringify(msg)), sessionKey);
  return { type: 'encrypted', payload: payload.toString('base64') };
}

export function decryptMessage(wire: WireMessage, sessionKey: Buffer): InnerMessage {
  if (wire.type !== 'encrypted') throw new Error('Expected encrypted message');
  const payload = decrypt(Buffer.from(wire.payload, 'base64'), sessionKey);
  return JSON.parse(payload.toString());
}
