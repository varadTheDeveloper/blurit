import {createHash} from 'node:crypto';

const hash=value=>
  createHash('sha256').update(JSON.stringify(value),'utf8').digest('base64url');

const leaf=sig=>hash(['reblurit/leaf/2',sig]);
const empty=hash(['reblurit/empty/2']);

function nextLevel(level) {
  const next=new Array(Math.ceil(level.length/2));
  for(let i=0;i<level.length;i+=2)
    next[i/2]=hash(['reblurit/branch/2',level[i],level[i+1]??level[i]]);
  return next;
}

function checkIndex(index,count) {
  if(!Number.isSafeInteger(index) || index<0 || index>=count)
    throw new RangeError('Invalid leaf index');
}

function pathFor(levels,index) {
  checkIndex(index,levels[0].length);
  const path=new Array(levels.length-1);
  for(let depth=0;depth<path.length;depth++) {
    const level=levels[depth];
    const sibling=index%2 ? index-1 : index+1;
    path[depth]=level[sibling]??level[index];
    index=Math.floor(index/2);
  }
  return path;
}

class MerkleIndex {
  #levels;

  constructor(events) {
    const count=events.length;
    const positions=new Map();
    let level=new Array(count);
    for(let i=0;i<count;i++) {
      const sig=events[i].sig;
      if(!positions.has(sig)) positions.set(sig,i);
      level[i]=leaf(sig);
    }
    const levels=[level];
    while(level.length>1) {
      level=nextLevel(level);
      levels.push(level);
    }
    this.#levels=levels;
    this.positions=positions;
    this.count=count;
    this.root=level[0]??empty;
  }

  path(index) {
    return pathFor(this.#levels,index);
  }
}

export function merkleIndex(events) {
  return new MerkleIndex(events);
}

export function merkleRoot(events) {
  let level=events.map(event=>leaf(event.sig));
  while(level.length>1) level=nextLevel(level);
  return level[0]??empty;
}

export function merklePath(events,index) {
  checkIndex(index,events.length);
  return merkleIndex(events).path(index);
}
