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
 await fs.writeFile(exe, '#!/usr/bin/env node\nconst fs=require("node:fs");const a=process.argv.slice(2);if(a[0]!=="--config"||!fs.existsSync(a[1])||a[2]!=="upload"||!fs.existsSync(a[3]))process.exit(2);const name=a[3];const fail=name.includes("fail"),skip=name.includes("duplicate");const target=a.find(x=>x.startsWith("--album="))?.slice(8);const partial=name.includes("album-error");const result={total:1,succeeded:fail||skip?0:1,failed:fail?1:0,skipped:skip?1:0};if(target&&!skip&&!fail){result.album=partial?{name:target,itemsAdded:0,error:"mock error"}:{name:target,itemsAdded:1,albumKeys:[target.startsWith("AF1Qip")?target:"AF1Qip_newAlbumKey123"]};}console.log(JSON.stringify(result));process.exit(fail||partial?1:0);\n',{mode:0o700});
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
  const destination=(mode,target,label='')=>({'X-Album-Mode':mode,'X-Album-Target':encodeURIComponent(target),'X-Album-Label':encodeURIComponent(label)});
  const existingKey='AF1Qip_existingAlbum123',newKey='AF1Qip_newAlbumKey123';
  for(const [mode,target] of [['existing','https://example.com/album/'+existingKey],['existing','AF1Qip'],['existing','https://photos.google.com/share/'+existingKey],['new','AUTO'],['new','auto'],['new',existingKey],['new',''],['new','A\nB'],['unknown','any']])assert.equal((await call('file.jpg',destination(mode,target))).status,400);
  assert.equal((await call('file.jpg',{'X-Album-Mode':'existing','X-Album-Target':'%XX'})).status,400);
  const upload=async(name,expected,opts={},key=null,label)=>{
    const resp=await call(name,opts);assert.equal(resp.status,202);const start=await resp.json();let result;
    for(let j=0;j<30;j++){await pause(100);result=await fetch(base+'/api/jobs/'+start.id,{headers:{Authorization:auth}}).then(r=>r.json());if(result.state!=='sending')break;}
    assert.equal(result.state,expected);assert.equal(result.albumKey,key);
    if(label)assert.equal(result.albumLabel,label);
    return result;
  };
  await upload('foto.jpg','done',{},null,'Biblioteca');
  await upload('duplicate.jpg','skipped');
  await upload('fail.jpg','error');
  await upload('viagem.jpg','done',destination('existing','https://photos.google.com/u/1/album/'+existingKey,'Viagem'),existingKey,'Viagem');
  const created=await upload('nova.jpg','done',destination('new','Férias 2026'),newKey,'Férias 2026');
  await upload('segunda.mp4','done',destination('existing',created.albumKey,'Férias 2026'),newKey,'Férias 2026');
  await upload('album-error.jpg','partial',destination('new','Férias'));
  await upload('duplicate.jpg','skipped',destination('existing',existingKey));
  const hist=await fetch(base+'/api/jobs',{headers:{Authorization:auth}}).then(r=>r.json());assert.equal(hist.length,8);
 }finally{child.kill();await fs.rm(dir,{recursive:true,force:true});}
});
