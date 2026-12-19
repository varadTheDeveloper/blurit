import { Aes128Gcm, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import { createOhttpClient, createStandardEncoding, ohttpFetch } from '@hpke/ohttp';

export const TARGET = 'https://board.invalid/request';
export function pack(obj, length) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  if (bytes.length > length) throw Error('Too large');
  const padded = new Uint8Array(length).fill(32);
  padded.set(bytes);
  return padded;
}

export async function exchange(action, config = __PUBLIC_CONFIG__, url = new URL('/ohttp', location.href).href, now = Date.now()) {
  const keyConfig = Uint8Array.from(atob(config), c => c.charCodeAt(0));
  const client = createOhttpClient({
    kem:new DhkemP256HkdfSha256(), kdf:new HkdfSha256(), aead:new Aes128Gcm(),
    encoding:createStandardEncoding(), keyConfig, relayUrl:url
  });
  // The .invalid target is encoded inside OHTTP and handled locally by the gateway.
  const body = pack({...action, minute:Math.floor(now / 60000)},4096);
  const result = await ohttpFetch(client,TARGET,{method:'POST',body,signal:AbortSignal.timeout(25000)});
  const response = await result.json();
  if (!result.ok || response.error) throw Error('Request rejected');
  return response;
}
