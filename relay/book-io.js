import {randomBytes} from 'node:crypto';
import {open,readFile,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {validateBook} from './peer-book.js';

export async function saveJSON(path,obj) {
  const data=JSON.stringify(obj,null,2);
  if (data===undefined) throw new Error('Expected JSON data');
  const tmp=`${path}.${randomBytes(16).toString('hex')}.tmp`;
  const file=await open(tmp,'wx',0o600);
  try {
    try {
      await file.writeFile(data+'\n','utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp,path);
  } catch (error) {
    await unlink(tmp).catch(()=>{});
    throw error;
  }
}

export async function readBook(dir) {
  const data=await readFile(join(dir,'peers.json'),'utf8');
  return validateBook(JSON.parse(data));
}

export async function updateBook(dir,transform) {
  const lock=join(dir,'peers.lock');
  const file=await open(lock,'wx',0o600);
  try {
    const current=await readBook(dir);
    const next=await validateBook(await transform(structuredClone(current)));
    if (!isDeepStrictEqual(current,next)) {
      await saveJSON(join(dir,'peers.json'),next);
      if (!isDeepStrictEqual(current.self,next.self)) {
        await saveJSON(join(dir,'invitation.json'),next.self);
      }
    }
    return next;
  } finally {
    try {
      await file.close();
    } finally {
      await unlink(lock);
    }
  }
}
// Never hold the operator lock while waiting on a network. If another writer
// changed the book, discard the poll and retry from fresh state next time.
export async function refreshBook(dir, poll) {
  const before = await readBook(dir)
  const next = await poll(structuredClone(before))
  if (isDeepStrictEqual(before, next)) return before
  return updateBook(dir, current => {
    if (!isDeepStrictEqual(before, current)) throw Error('Concurrent changes')
    return next
  })
}
