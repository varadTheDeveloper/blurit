import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {verifyDirectory,directoryPayload} from './directory.js';
import {signSnapshot,verifySnapshot} from './snapshots.js';
import {applyDelta,mountDelta} from './delta.js';
import {getJSON} from './outbound.js';
import {openFromCards} from './open-network.js';
import {readBook} from './book-io.js';
import {followed} from './peer-book.js';
import {TTL} from './protocol.js';
import {merkleIndex} from './merkle.js';

export async function loadMesh(env=process.env) {
  if(env.MANAGED_SITE) {
    if(env.TRUST_FILE || env.DIRECTORY_FILE || env.PEERS_FILE) throw Error('Invalid mixed site configuration');
    const book=await readBook(env.MANAGED_SITE);
    if(book.self.status!=='active' || book.self.expires<=Date.now()) throw Error('Invalid local invitation');
    const {trust,directory:doc}=await openFromCards([book.self.card,...followed(book).map(i=>i.card)]);
    return {trust,doc,book,fingerprint:createHash('sha256').update(directoryPayload(doc)).digest('hex')};
  }
  if(!env.TRUST_FILE && !env.DIRECTORY_FILE) return null;
  if(!env.TRUST_FILE || !env.DIRECTORY_FILE || env.PEERS_FILE) throw Error('Invalid mesh settings');
  const trust=JSON.parse(readFileSync(env.TRUST_FILE,'utf8'));
  const doc=await verifyDirectory(JSON.parse(readFileSync(env.DIRECTORY_FILE,'utf8')),trust);
  const fingerprint=createHash('sha256').update(directoryPayload(doc)).digest('hex');
  return {trust,doc,fingerprint};
}

export function meshRoutes({doc,store,origin,pem,now=Date.now,managed=false,auto=false,get=getJSON}) {
  const {network,nodes}=doc;
  const authorized=new Set(nodes.map(n=>n.origin));
  // One signature-only tree per publisher. Plaintext always comes from storage.
  const indexes=new Map();
  // Dynamic members are eligible for reads only. Keep the pinned routing
  // directory unchanged so a newcomer cannot become a browser's entry.
  let readOrigins=[];
  function setPeers(cards) {
    if(!auto || managed || doc.v!==3 || !nodes.every(n=>cards.some(c=>c.origin===n.origin)))
      throw Error('Cannot replace pinned publishers');
    const ids=cards.map(c=>c.origin);
    store.setSources(ids);
    authorized.clear();
    for(const id of ids) authorized.add(id);
    for(const id of indexes.keys()) if(!authorized.has(id)) indexes.delete(id);
    readOrigins=ids.filter(id=>!nodes.some(n=>n.origin===id));
  }
  const fresh=(head,time)=>head.issued<=time && time-head.issued<120000;

  function remember(source,head,leaves) {
    const {revision,issued,sig}=head;
    const prior=indexes.get(source);
    if(prior && prior.sig===sig && prior.revision===revision && prior.issued===issued)
      return prior;
    const entry={revision,issued,sig,tree:merkleIndex(leaves)};
    indexes.set(source,entry);
    return entry;
  }

  function forget(source,entry) {
    if(indexes.get(source)===entry) indexes.delete(source);
  }

  async function snapshot(source,forProof=false) {
    const time=now();
    if(time>=doc.expires || !authorized.has(source)) return null;
    const state=await store.snapshot(source,time);
    if(!state || (state.withheld && !forProof)) return null;
    const {withheld,...copy}=state;
    if(source===origin) {
      const cached=indexes.get(source);
      if(cached && cached.revision===copy.revision &&
          cached.issued<=time && time-cached.issued<20000 &&
          cached.tree.count===copy.events.length &&
          copy.events.every((event,i)=>cached.tree.positions.get(event.sig)===i)) {
        return {...copy,issued:cached.issued,sig:cached.sig};
      }
      const signed=signSnapshot({...copy,pem,now:time});
      remember(source,signed,signed.events);
      return signed;
    }
    if(forProof) {
      if(!fresh(copy,time)) return null;
      const leaves=await store.proofLeaves(source,copy.sig,time);
      if(!leaves) return null;
      remember(source,copy,leaves);
      return {...copy,events:leaves};
    }
    // A mirror can only serve an intact, currently valid signed snapshot.
    try { return verifySnapshot(copy,{network,origin:source,now:time}); }
    catch { return null; }
  }

  async function proofIndex(source) {
    const time=now();
    if(time>=doc.expires || !authorized.has(source)) return null;
    const cached=indexes.get(source);
    if(source!==origin && cached) {
      // This lookup checks the current head signature and proof expiry without
      // reading, sorting or decoding the publisher's plaintext event records.
      if(fresh(cached,time) && await store.hasProof(source,cached.sig,time))
        return cached;
      forget(source,cached);
    }
    const copy=await snapshot(source,true);
    return copy && remember(source,copy,copy.events);
  }

  function mount(app) {
    mountDelta(app,snapshot,now);
    if (!managed) app.get('/relay/v2/directory',(req,res)=>res.json(doc));
    app.get('/relay/v2/snapshot/:origin',async(req,res)=>{
      const copy=await snapshot(req.params.origin);
      if(!copy) return res.status(404).end();
      res.json(copy);
    });
  }

  async function sync(node) {
    if(node.origin===origin || !authorized.has(node.origin) || now()>=doc.expires) return;
    // Try the owner first, rotating approved alternate mirrors.
    const others=nodes.filter(n=>n.origin!==origin && n.origin!==node.origin);
    const start=others.length ? Math.floor(now()/15000)%others.length : 0;
    const choices=[node,...others.slice(start),...others.slice(0,start)].slice(0,3);
    const base=await store.snapshot(node.origin,now());
    const options={network,origin:node.origin};
    for(const candidate of choices) {
      try {
        const fetchPart=path=>get(candidate.url,path,{
          local:candidate.url.startsWith('http://127.0.0.1:'),limit:4*1024*1024,timeout:6000
        });
        let copy;
        if(base){
          try {
            const diff=await fetchPart('/relay/v4/delta/'+node.origin+'/'+base.revision);
            copy=applyDelta(base,diff,{...options,now:now()});
          } catch { /* A stale cursor or legacy peer requires a complete verified snapshot. */ }
        }
        if(!copy) {
          const full=await fetchPart('/relay/v2/snapshot/'+node.origin);
          copy=verifySnapshot(full,{...options,now:now()});
        }
        if(now()>=doc.expires || !authorized.has(node.origin)) return;
        if(await store.mergeSnapshot(copy,now())) indexes.delete(node.origin);
        return candidate.origin;
      } catch { /* Try a different approved source. */ }
    }
    throw Error('No recent valid snapshot');
  }

  async function page(offset) {
    const time=now();
    const records=await store.feed(time,11,offset);
    const heads=new Map();
    const posts=[];
    if(time<doc.expires) {
      const sources=new Set(records.slice(0,10).map(event=>event.origin));
      await Promise.all([...sources].map(async source=>{
        heads.set(source,await proofIndex(source));
      }));
      const current=now();
      if(current<doc.expires) {
        for(const event of records.slice(0,10)) {
          const head=heads.get(event.origin);
          if(!head || event.kind!=='post' || event.created<=current-TTL ||
              !fresh(head,current)) continue;
          const {revision,issued,sig,tree}=head;
          const index=tree.positions.get(event.sig);
          if(index===undefined) continue;
          posts.push({event,proof:{
            revision,issued,sig,index,count:tree.count,path:tree.path(index)
          }});
        }
      }
    } else {
      indexes.clear();
    }
    return {posts:posts.filter(p=>authorized.has(p.event.origin)),more:records.length>10,
      ...(auto ? {readOrigins} : {})};
  }

  return {mount,sync,snapshot,page,setPeers};
}
