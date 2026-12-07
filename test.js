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
  assert.equal((await fetch(base+'/api/albums')).status,401);
  const catalog=await fetch(base+'/api/albums',{headers:{Authorization:auth}}).then(r=>r.json());
  assert.equal(catalog.available,false);
  assert.equal((await fetch(base+'/api/albums',{method:'POST',headers:{Authorization:auth},body:'{}'})).status,403);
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


test('upload button works when readiness request fails; invalid destination and retry are visible', async()=>{
  const vm=require('node:vm');
  const html=await fs.readFile(path.join(__dirname,'index.html'),'utf8');
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  class Element {
    constructor(value=''){this.value=value;this.disabled=false;this.children=[];this.classList={toggle(){},add(){},remove(){}};}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    add(child){this.children.push(child);}
    addEventListener(){}
    focus(){this.focused=true;}
  }
  const nodes=new Map([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],new Element()]));
  nodes.get('album-mode').value='normal';
  const e=id=>nodes.get(id);
  let code=503,posts=[];
  class FakeXHR {
    constructor(){this.headers={};this.upload={};}
    open(method,url){this.url=url;}
    setRequestHeader(key,val){this.headers[key]=val;}
    send(file){posts.push({file,headers:this.headers});this.status=code;this.responseText=JSON.stringify(code===202?{id:'mock-job',albumLabel:'Biblioteca'}:{error:'Configuração da conta ausente.'});this.onload();}
  }
  const context=vm.createContext({
    document:{getElementById:e,createElement:()=>new Element()},
    Option:class {constructor(label,value){this.label=label;this.value=value;}},
    localStorage:{getItem(){return null;},setItem(){}},
    URL,XMLHttpRequest:FakeXHR,
    fetch:async url=>{
      if(url==='/api/status')throw Error('temporary status failure');
      if(url==='/api/jobs')return {ok:true,json:async()=>[]};
      if(url==='/api/jobs/mock-job')return {ok:true,json:async()=>({id:'mock-job',name:'foto.jpg',size:20,state:'done',message:'Confirmado',albumLabel:'Biblioteca'})};
      throw Error('Unexpected URL '+url);
    },
    setTimeout(fn){queueMicrotask(fn);},setInterval(){},
  });
  vm.runInContext(script,context);
  await new Promise(r=>setImmediate(r));
  e('files').onchange({target:{files:[{name:'foto.jpg',size:20,lastModified:1}],value:''}});
  assert.equal(e('send').disabled,false);
  e('album-mode').value='new';e('album-mode').onchange();
  await e('send').onclick();
  assert.equal(posts.length,0);assert.equal(e('new-album').focused,true);
  assert.match(e('album-notice').textContent,/nome/);
  e('album-mode').value='normal';e('album-mode').onchange();
  await e('send').onclick();
  assert.equal(posts.length,1);
  assert.match(e('album-notice').textContent,/Configuração da conta ausente/);
  assert.equal(e('send').disabled,false);
  code=202;
  await e('send').onclick();
  assert.equal(posts.length,2);
  assert.equal(posts[1].headers['X-Album-Mode'],'normal');
  assert.equal(vm.runInContext('queue[0].state',context),'done');
  assert.equal(e('send').disabled,true);
});


test('saved albums migrate to the server, reload on a new browser and require no link',async()=>{
  const vm=require('node:vm');
  const html=await fs.readFile(path.join(__dirname,'index.html'),'utf8');
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const remote=new Map();
  let blocked=false,offline=false;
  class Element {
    constructor(){this.value='';this.disabled=false;this.children=[];this.classList={toggle(){},add(){},remove(){}};}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    add(child){this.children.push(child);}
    addEventListener(){}
    focus(){}
  }
  const makePage=async(data=new Map())=>{
    const nodes=new Map([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],new Element()]));
    const e=id=>nodes.get(id);
    e('album-mode').value='normal';
    const localStorage={getItem(key){return data.get(key)||null;},setItem(key,value){if(blocked)throw Error('storage blocked');data.set(key,value);}};
    const context=vm.createContext({
      document:{getElementById:e,createElement:()=>new Element()},
      Option:class {constructor(label,value){this.label=label;this.value=value;}},
      localStorage,URL,
      fetch:async (url,opts)=>{
        if(url==='/api/albums'){
          if(offline)throw Error('offline');
          if(opts?.method==='POST'){
            const {albums,overwrite}=JSON.parse(opts.body);
            for(const a of albums){if(overwrite||!remote.has(a.key))remote.set(a.key,a);}
          }
          return {ok:true,json:async()=>({available:true,albums:[...remote.values()]})};
        }
        return {ok:true,json:async()=>url==='/api/status'?{engine:true,account:true,busy:false,maxBytes:4*1024*1024*1024}:[]};
      },
      setInterval(){},
    });
    vm.runInContext(script,context);
    await new Promise(r=>setImmediate(r));
    e('album-mode').value='existing';e('album-mode').onchange();
    return {e,dest:()=>vm.runInContext('destination()',context)};
  };
  const id='AF1Qip_filmesAlbum123',old='AF1Qip_oldAlbum123';
  let page=await makePage(new Map([['galeria.albums.v1',JSON.stringify([{key:old,label:'Antigo'}])]]));
  assert.equal(remote.get(old).label,'Antigo');
  assert.equal(page.e('album-registration').hidden,true);
  page.e('album-register').onclick();
  assert.equal(page.e('album-registration').hidden,false);
  page.e('album-target').value='https://photos.google.com/u/1/album/'+id;page.e('album-target').oninput();
  page.e('album-label').value='Filmes';page.e('album-label').oninput();
  await page.e('save-album').onclick();
  assert.match(page.e('album-notice').textContent,/salvo permanentemente/);
  assert.equal(remote.get(id).label,'Filmes');
  assert.equal(page.e('album-registration').hidden,true);
  // Album cards show saved albums and take the user straight to upload.
  page.e('nav-albums').onclick();
  assert.equal(page.e('albums-page').hidden,false);
  assert.equal(page.e('upload-page').hidden,true);
  page.e('grid-search').value='filmes';page.e('grid-search').oninput();
  assert.equal(page.e('grid-count').textContent,'1 álbum');
  const tile=page.e('album-gallery').children[0];
  assert.equal(tile.children[1].children[0].textContent,'Filmes');
  const actions=tile.children[1].children[2];
  assert.equal(actions.children[1].href,'https://photos.google.com/album/'+id);
  actions.children[0].onclick();
  assert.equal(page.e('upload-page').hidden,false);
  assert.equal(page.dest().target,id);
  assert.equal(page.e('album-registration').hidden,true);
  page.e('nav-history').onclick();
  assert.equal(page.e('history-page').hidden,false);
  page.e('nav-albums').onclick();
  page.e('grid-new').onclick();
  assert.equal(page.e('album-mode').value,'new');
  assert.equal(page.e('upload-page').hidden,false);
  page.e('nav-albums').onclick();
  page.e('grid-register').onclick();
  assert.equal(page.e('album-registration').hidden,false);
  // A completely new browser, including blocked local storage, sees the server catalog.
  blocked=true;
  page=await makePage();
  page.e('album-search').value='filmes';page.e('album-search').oninput();
  assert.equal(page.dest().target,id);
  assert.equal(page.e('album-results').value,id);
  assert.equal(page.e('album-validation').hidden,true);
  assert.equal(page.e('album-registration').hidden,true);
  assert.match(page.e('search-note').textContent,/Não precisa colar/);
  page.e('album-search').value='outro';page.e('album-search').oninput();
  assert.equal(page.dest(),null);
  assert.equal(page.e('album-registration').hidden,true);
  // Duplicate titles must be disambiguated rather than silently selecting an album.
  const duplicate='AF1Qip_filmesOutro123';
  page.e('album-register').onclick();
  page.e('album-target').value=duplicate;page.e('album-target').oninput();
  page.e('album-label').value='Filmes';await page.e('save-album').onclick();
  page=await makePage();
  page.e('album-search').value='filmes';page.e('album-search').oninput();
  assert.equal(page.dest(),null);
  page.e('album-results').value=duplicate;page.e('album-results').onchange();
  assert.equal(page.dest().target,duplicate);
  assert.equal(page.e('album-registration').hidden,true);
  offline=true;
  page.e('album-register').onclick();
  page.e('album-target').value='AF1Qip_novoAlbum789';page.e('album-target').oninput();
  page.e('album-label').value='Outro';await page.e('save-album').onclick();
  assert.match(page.e('album-notice').textContent,/não foi possível guardar/);
});
