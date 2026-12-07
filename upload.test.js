const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const net=require('node:net');
const {issue,verify}=require('./bridge-auth');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const secret='mock-test-secret-only-not-a-real-key-123';
const ORIGIN='https://gallery.example.test';
test('signed tokens expire and cannot be tampered with',()=>{
  const token=issue(secret,1000000);
  assert.ok(verify(secret,'Bearer '+token,1000000));
  assert.equal(verify(secret,'Bearer '+token,1000000+900000),false);
  assert.equal(verify(secret+'changed','Bearer '+token,1000000),false);
  assert.equal(verify(secret,'Bearer '+token+'x',1000000),false);
});
test('chunked uploader accepts restricted origin, validates chunks, sends to GoToHP and confirms album',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'uploader-test-'));
  const bin=path.join(dir,'mock-engine');
  await fs.writeFile(bin,'#!/bin/sh\n'+
    'test -f "$2" || exit 1\n'+
    'printf "%s" \'{"total":1,"succeeded":1,"skipped":0,"failed":0,"album":{"albumKeys":["AF1Qip_testAlbum123"],"itemsAdded":1}}\'\n',{mode:0o700});
  const port=await new Promise((resolve,reject)=>{const s=net.createServer();s.on('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
  const child=spawn(process.execPath,['upload-server.js'],{cwd:__dirname,env:{PATH:process.env.PATH,PORT:String(port),GOTOHP_BIN:bin,GOTOHP_CONFIG:'mock private config',UPLOAD_BRIDGE_SECRET:secret,GALLERY_ORIGIN:ORIGIN,MAX_UPLOAD_BYTES:String(16*1024*1024)},stdio:['ignore','pipe','pipe']});
  try{
    const base='http://127.0.0.1:'+port;
    for(let i=0;i<100;i++){try{if((await fetch(base+'/healthz')).ok)break;}catch{}await delay(30);}
    const h={Authorization:'Bearer '+issue(secret),Origin:ORIGIN};
    const request=(url,opts={})=>fetch(base+url,{...opts,headers:{...h,...opts.headers}});
    assert.equal((await fetch(base+'/api/jobs')).status,401);
    assert.equal((await request('/api/jobs',{headers:{Origin:'https://evil.example'}})).status,403);
    const preflight=await fetch(base+'/api/upload/start',{method:'OPTIONS',headers:{Origin:ORIGIN}});
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),ORIGIN);
    const status=await request('/api/status').then(r=>r.json());assert.equal(status.engine,true);assert.equal(status.account,true);
    const start=(size,name='sample.mp4')=>request('/api/upload/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,size,mode:'new',target:'Teste'})});
    assert.equal((await start(status.maxBytes+1)).status,413);
    assert.equal((await start(10,'bad.txt')).status,400);
    const started=await start(status.chunkBytes+16);assert.equal(started.status,201);const job=await started.json();
    assert.equal((await start(10)).status,409);
    const part=(offset,buf)=>request('/api/upload/'+job.id+'/chunk',{method:'PUT',headers:{'X-Upload-Offset':String(offset)},body:buf});
    assert.equal((await part(7,Buffer.alloc(2))).status,409);
    assert.equal((await part(0,Buffer.alloc(1))).status,400);
    assert.equal((await part(0,Buffer.alloc(status.chunkBytes))).status,200);
    assert.equal((await request('/api/upload/'+job.id+'/finish',{method:'POST'})).status,409);
    assert.equal((await part(status.chunkBytes,Buffer.alloc(16))).status,200);
    const finished=await request('/api/upload/'+job.id+'/finish',{method:'POST'});assert.equal(finished.status,202);
    let result;
    for(let i=0;i<50;i++){await delay(40);result=await request('/api/jobs/'+job.id).then(r=>r.json());if(result.state!=='sending')break;}
    assert.equal(result.state,'done');assert.equal(result.albumKey,'AF1Qip_testAlbum123');
    const cancelled=await start(100).then(r=>r.json());
    assert.equal((await request('/api/upload/'+cancelled.id,{method:'DELETE'})).status,200);
    assert.equal((await request('/api/status').then(r=>r.json())).busy,false);
  }finally{child.kill();await fs.rm(dir,{recursive:true,force:true});}
});
