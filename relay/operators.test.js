import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {generateKey,identity} from './protocol.js';
const cli=fileURLToPath(new URL('./operators.js',import.meta.url));

test('operator CLI verifies votes, rejects conflicting re-signs, rotates persisted directory', async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'rb-directory-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  let hash='';
  const run=async(...args)=>(await promisify(execFile)(process.execPath,[cli,...args],{
    cwd,windowsHide:true,env:{...process.env,APPROVE_SHA256:hash}
  })).stdout.trim();
  const save=(name,data)=>writeFileSync(join(cwd,name),JSON.stringify(data));
  const read=name=>JSON.parse(readFileSync(join(cwd,name)));
  const keys=await Promise.all(['a','b','c'].map(id=>run('keygen',id+'.pem')));
  save('trust.json',{keys,network:'test-chain',minimum:1});
  const nodes=[1,2,3].map(i=>({origin:identity(generateKey()).origin,
    url:'http://127.0.0.1:'+(12000+i),entry:'http://127.0.0.1:'+(13000+i),
    config:randomBytes(76).toString('base64')}));
  save('nodes.json',nodes);
  async function draft(version,name){
    await run('draft','trust.json','nodes.json',String(version),name);
    hash=JSON.parse(await run('inspect','trust.json',name)).sha256;
  }
  async function vote(version){
    const d=version+'.json';
    await draft(version,d);
    await Promise.all(['a','b'].map(id=>run('sign','trust.json',d,id+'.pem',id+d)));
    await run('combine','trust.json',d,'signed'+d,'a'+d,'b'+d);
    assert.equal(JSON.parse(await run('verify','trust.json','signed'+d)).sha256,hash);
    return read('signed'+d);
  }
  const v1=await vote(1);
  save('nodes.json',nodes.slice(0,2));
  await draft(1,'other.json');
  await assert.rejects(run('sign','trust.json','other.json','a.pem','other-vote.json'),/Conflicting/);
  const v2=await vote(2);
  let doc=v1;
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(doc));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  save('seeds.json',['http://127.0.0.1:'+server.address().port]);
  for(const version of [1,2,2]){
    await run('discover','trust.json','seeds.json','cached.json');
    assert.equal(read('cached.json').version,version);
    doc=doc===v1?v2:v1;
  }
});
