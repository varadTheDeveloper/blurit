import {createHash, timingSafeEqual} from 'node:crypto';
import express from 'express';
import { Aes128Gcm, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import { createOhttpGateway, createOhttpGatewayHandler, createStandardEncoding } from '@hpke/ohttp';
import { pack, TARGET } from './client.js';
import { normalizeText } from './protocol.js';

const kem = new DhkemP256HkdfSha256();
export async function newGatewayKey() {
  const {privateKey, publicKey} = await kem.generateKeyPair();
  return {
    secret: Buffer.from(await kem.serializePrivateKey(privateKey)).toString('base64'),
    pub: Buffer.from(await kem.serializePublicKey(publicKey)).toString('base64')
  };
}

export async function openGateway({secret,pub}) {
  return createOhttpGateway({
    keyId:1, kem,
    privateKey:await kem.deserializePrivateKey(Uint8Array.from(Buffer.from(secret,'base64')).buffer),
    publicKey:await kem.deserializePublicKey(Uint8Array.from(Buffer.from(pub,'base64')).buffer),
    kdfAeadPairs:[{kdf:new HkdfSha256(),aead:new Aes128Gcm()}],
    encoding:createStandardEncoding()
  });
}

const exact = (data, names) => Object.keys(data).sort().join('|') === names &&
  names.split('|').every(k => Object.hasOwn(data,k));

const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

async function dispatch(req, store, signer, now, digest, directory, federation) {
  if (req.url !== TARGET || req.method !== 'POST' || [...req.headers].length) throw Error();
  const raw = await req.arrayBuffer();
  if (raw.byteLength !== 4096) throw Error();
  const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  if (directory) {
    if (now>=directory.expires || data.network!==directory.network || data.version!==directory.version) throw Error();
    delete data.network;
    delete data.version;
  }
  const {minute,action} = data;
  const current = Math.floor(now/60000);
  if (!Number.isSafeInteger(minute) || minute < current-2 || minute > current+1) throw Error();
  // Keep a short-lived fingerprint through the entire acceptance window, even across restarts.
  if (!await store.claim(digest,(minute+3)*60000)) throw Error();
  if (action === 'read' && exact(data,'action|minute|offset')) {
    if (!Number.isSafeInteger(data.offset) || data.offset < 0 || data.offset > 1000000) throw Error();
    if(directory) return federation.page(data.offset);
    const events = await store.feed(now,11,data.offset);
    return {posts:events.slice(0,10).map(e=>({id:e.id,text:e.text,created_at:new Date(e.created).toISOString()})),more:events.length>10};
  }
  if (action === 'post') {
    const authorDelete = Object.hasOwn(data,'deleteHash');
    if (!exact(data,authorDelete ? 'action|deleteHash|minute|text' : 'action|minute|text')) throw Error();
    if (authorDelete && !hex64(data.deleteHash)) throw Error();
    const text = normalizeText(data.text);
    // Round down so coarser timestamps never extend the post lifetime.
    const event = await store.publish(seq => signer.post(text,current*60000,seq),
      authorDelete ? data.deleteHash : undefined);
    return authorDelete ? {ok:true,id:event.id} : {ok:true};
  }
  if (action === 'delete' && exact(data,'action|id|minute|secret')) {
    if (!hex64(data.id) || !hex64(data.secret)) throw Error();
    const hash = createHash('sha256').update(data.secret,'ascii').digest('hex');
    const removed = await store.remove(data.id,(seq,old) => signer.remove(old,seq),now,hash);
    if (!removed) throw Error();
    return {ok:true};
  }
  if (action === 'report' && exact(data,'action|id|minute') && hex64(data.id)) {
    await store.flag(data.id, now);
    return {ok:true};
  }
  throw Error();
}

export function gatewayRoute({gateway, token, store, signer, now=Date.now, directory, federation}) {
  const router = express.Router();
  const expected = Buffer.from('Bearer '+token);
  router.post('/', (req,res,next)=>{
    const got = Buffer.from(req.get('authorization') || '');
    if (got.length!==expected.length || !timingSafeEqual(got,expected)) return res.status(401).end();
    if (req.get('content-type') !== 'message/ohttp-req') return res.status(415).end();
    next();
  }, express.raw({type:'message/ohttp-req',limit:8192,inflate:false}), async (req,res)=>{
    try {
      const digest = createHash('sha256').update(req.body).digest('hex');
      const handler = createOhttpGatewayHandler({gateway,forward:async inner=>{
        let data;
        try {
          data = await dispatch(inner,store,signer,now(),digest,directory,federation);
          if (directory) data.version=directory.version;
        }
        catch { data = {error:true}; }
        return new Response(pack(data,directory ? 49152 : 32768));
      }});
      const response = await handler(new Request('https://publisher.invalid/gateway',{
        method:'POST',headers:{'Content-Type':'message/ohttp-req'},body:req.body
      }));
      if (!response.ok) throw Error();
      res.set({'Content-Type':'message/ohttp-res','Cache-Control':'no-store'});
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.status(400).end(); }
  });
  return router;
}
