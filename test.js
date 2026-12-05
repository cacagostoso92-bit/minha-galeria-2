const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const net=require('node:net');

test('auth, upload, duplicate, failure, validation and status',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'galeria-test-'));
 const exe=path.join(dir,'fake-cli'), cfg=path.join(dir,'fake.config');
 await fs.writeFile(cfg,'test-only');
 await fs.writeFile(exe, '#!/usr/bin/env node\nconst fs=require("node:fs");const a=process.argv.slice(2);if(a[0]!=="--config"||!fs.existsSync(a[1])||a[2]!=="upload"||!fs.existsSync(a[3]))process.exit(2);const name=a[3];const fail=name.includes("fail"),skip=name.includes("duplicate");console.log(JSON.stringify({total:1,succeeded:fail||skip?0:1,failed:fail?1:0,skipped:skip?1:0}));process.exit(fail?1:0);\n',{mode:0o700});
 const p=await new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>r(port));});});
 const child=spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:String(p),APP_PASSWORD:'test-password',GOTOHP_BIN:exe,GOTOHP_CONFIG_PATH:cfg},stdio:'ignore'});
 const base='http://127.0.0.1:'+p,auth='Basic '+Buffer.from('owner:test-password').toString('base64');
 const pause=ms=>new Promise(r=>setTimeout(r,ms));
 try{
  let health;for(let i=0;i<40;i++){try{health=await fetch(base+'/healthz');break;}catch{await pause(100);}}
  assert.equal(health.status,200);
  assert.equal((await fetch(base+'/')).status,401);
  const status=await fetch(base+'/api/status',{headers:{Authorization:auth}}).then(r=>r.json());assert.equal(status.engine,true);assert.equal(status.account,true);assert.equal(status.maxBytes,4*1024*1024*1024);
  const hugeStatus=await new Promise((resolve,reject)=>{
    const request=require('node:http').request(base+'/api/upload',{method:'POST',headers:{Authorization:auth,'X-Upload-Request':'1','X-File-Name':'video.mp4','Content-Length':String(4*1024*1024*1024+1)}},response=>{response.resume();response.on('end',()=>{resolve(response.statusCode);request.destroy();});});
    request.on('error',reject);request.flushHeaders();
  });
  assert.equal(hugeStatus,413);
  const call=(name,extra={})=>fetch(base+'/api/upload',{method:'POST',headers:{Authorization:auth,'X-Upload-Request':'1','X-File-Name':encodeURIComponent(name),...extra},body:Buffer.from('fake media')});
  assert.equal((await call('wrong.txt')).status,400);assert.equal((await call('file.jpg',{Origin:'https://wrong.example'})).status,403);
  for(const [name,state] of [['foto.jpg','done'],['duplicate.jpg','skipped'],['fail.jpg','error']]){
    const resp=await call(name);assert.equal(resp.status,202);const start=await resp.json();let result;
    for(let j=0;j<30;j++){await pause(100);result=await fetch(base+'/api/jobs/'+start.id,{headers:{Authorization:auth}}).then(r=>r.json());if(result.state!=='sending')break;}
    assert.equal(result.state,state);
  }
  const hist=await fetch(base+'/api/jobs',{headers:{Authorization:auth}}).then(r=>r.json());assert.equal(hist.length,3);
 }finally{child.kill();await fs.rm(dir,{recursive:true,force:true});}
});
