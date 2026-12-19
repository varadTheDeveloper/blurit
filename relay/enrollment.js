import {randomBytes} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {generateKey,identity} from './protocol.js';
import {newGatewayKey} from './gateway.js';
import {makeCard,issueInvitation} from './invitation.js';
import {createBook,validateBook} from './peer-book.js';
import {saveJSON,updateBook} from './book-io.js';

const privateOptions={flag:'wx',mode:0o600};
const secret=()=>randomBytes(32).toString('hex');

function gatewayConfig({pub}) {
  const key=Buffer.from(pub,'base64');
  if (key.length!==65 || key[0]!==4) {
    throw new Error('Invalid P-256 gateway public key');
  }
  // RFC 9458 key configuration list with one P-256/HKDF-SHA256/AES-128-GCM key.
  return Buffer.concat([
    Buffer.from([0,74,1,0,16]),
    key,
    Buffer.from([0,4,0,1,0,1])
  ]).toString('base64');
}

async function provision(dir,network,url,entry,share,previous=null) {
  if (typeof share!=='boolean') throw new Error('Invalid sharing preference');

  const pem=generateKey();
  const gateway=await newGatewayKey();
  const card=await makeCard({
    network,url,entry,pem,config:gatewayConfig(gateway)
  });
  const self=await issueInvitation({
    card,pem,share,
    revision:previous ? previous.book.self.revision+1 : 1,
    previousPem:previous?.pem ?? null
  });

  const initial=await createBook(self);
  const peers=previous
    ? previous.book.peers.filter(({invite})=>
        invite.card.origin!==previous.book.self.card.origin &&
        invite.card.origin!==card.origin)
    : [];
  const book=await validateBook({...initial,peers});

  // Exclusive creation protects existing sites and unfinished enrollments.
  await mkdir(dir,{mode:0o700});
  await writeFile(join(dir,'relay.pem'),pem,privateOptions);
  await saveJSON(join(dir,'gateway.private.json'),gateway);
  await saveJSON(join(dir,'secrets.private.json'),{
    token:secret(),admin:secret()
  });
  // SQLite initializes the empty database when the store first opens it.
  await writeFile(join(dir,'board.sqlite'),Buffer.alloc(0),privateOptions);
  await saveJSON(join(dir,'invitation.json'),book.self);
  // The verified book is the completion marker.
  await saveJSON(join(dir,'peers.json'),book);
  return book;
}

export async function initSite(dir,network,url,entry,share=false) {
  return provision(dir,network,url,entry,share);
}

export async function changeIdentity(dir,action,share=false) {
  if (!['renew','revoke','rotate'].includes(action)) {
    throw new Error('Unknown identity action');
  }
  if (typeof share!=='boolean') throw new Error('Invalid sharing preference');

  const destination=resolve(dir)+'-rotated';
  let rotated;
  const updated=await updateBook(dir,async book=>{
    const {self}=book;
    if (self.status==='revoked') {
      throw new Error('This identity is permanently revoked');
    }
    if (!Number.isSafeInteger(self.revision+1)) {
      throw new Error('Invitation revision exhausted');
    }

    const pem=await readFile(join(dir,'relay.pem'),'utf8');
    if (identity(pem).origin!==self.card.origin) {
      throw new Error('Signing key does not match the site identity');
    }

    if (action==='rotate') {
      const {network,url,entry}=self.card;
      rotated=await provision(destination,network,url,entry,share,{book,pem});
      return book;
    }

    const revoked=action==='revoke';
    const invite=await issueInvitation({
      card:self.card,pem,revision:self.revision+1,
      status:revoked ? 'revoked' : 'active',
      share:revoked ? false : share
    });
    return {...book,self:invite};
  });

  if (rotated) {
    console.warn(
      `New identity created in ${destination}. `+
      `Stop and retire ${resolve(dir)} before starting the new site. `+
      'Keep the old database separate.'
    );
    return rotated;
  }
  return updated;
}
export const renewalWindow = 7 * 86400000

// An online site renews before expiry. Never reactivate a stopped,
// expired or revoked identity through a timer.
export async function renewIfDue(dir) {
  return updateBook(dir,async book=>{
    const {self}=book
    const now=Date.now()
    if(self.status!=='active'||self.expires<=now||self.expires-now>renewalWindow) return book
    const pem=await readFile(join(dir,'relay.pem'),'utf8')
    const invite=await issueInvitation({
      card:self.card,pem,revision:self.revision+1,share:self.share,now
    })
    return {...book,self:invite}
  })
}
