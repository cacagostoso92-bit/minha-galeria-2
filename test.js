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
 const child=spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:String(p),APP_PASSWORD:'test-password',SESSION_SECRET:'test-session-key',RENDER_EXTERNAL_URL:'',GOTOHP_BIN:exe,GOTOHP_CONFIG_PATH:cfg},stdio:'ignore'});
 const base='http://127.0.0.1:'+p;let auth;
 const pause=ms=>new Promise(r=>setTimeout(r,ms));
 try{
  let health;for(let i=0;i<40;i++){try{health=await fetch(base+'/healthz');break;}catch{await pause(100);}}
  assert.equal(health.status,200);
  const redirect=await fetch(base+'/',{redirect:'manual'});
  assert.equal(redirect.status,303);assert.equal(redirect.headers.get('location'),'/login');assert.equal(redirect.headers.get('www-authenticate'),null);
  const loginPage=await fetch(base+'/login');
  assert.equal(loginPage.status,200);assert.equal(loginPage.headers.get('referrer-policy'),'same-origin');assert.match(await loginPage.text(),/Bem-vindo de volta/);
  const login=async(pass,options={})=>fetch(base+'/login',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/x-www-form-urlencoded',...options.headers},body:new URLSearchParams({username:'owner',password:pass,remember:'yes'})});
  const invalid=await login('wrong');assert.equal(invalid.status,303);assert.equal(invalid.headers.get('location'),'/login?error=invalid');assert.equal(invalid.headers.get('set-cookie'),null);
  const errorPage=await fetch(base+'/login?error=invalid');assert.match(await errorPage.text(),/Usuário ou senha incorretos/);
  const cross=await login('test-password',{headers:{Origin:'https://foreign.example'}});assert.equal(cross.status,403);assert.equal(cross.headers.get('set-cookie'),null);
  for(const fetchSite of ['cross-site','same-site','none']){
    const rejected=await login('test-password',{headers:{Origin:'null','Sec-Fetch-Site':fetchSite}});
    assert.equal(rejected.status,403);assert.equal(rejected.headers.get('set-cookie'),null);
  }
  assert.equal((await login('test-password',{headers:{Origin:'null'}})).status,403);
  const logged=await login('test-password',{headers:{Origin:'null','Sec-Fetch-Site':'same-origin'}});assert.equal(logged.status,303);assert.equal(logged.headers.get('location'),'/');
  const setCookie=logged.headers.get('set-cookie');assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/SameSite=Lax/);assert.match(setCookie,/Max-Age=604800/);
  auth=setCookie.split(';')[0];
  const home=await fetch(base+'/',{headers:{Cookie:auth}});assert.equal(home.status,200);assert.match(await home.text(),/action="\/logout"/);
  const tampered=auth.slice(0,-10)+'AAAAAAAAAA';assert.equal((await fetch(base+'/api/status',{headers:{Cookie:tampered}})).status,401);
  const oldBasic='Basic '+Buffer.from('owner:test-password').toString('base64');const old=await fetch(base+'/api/status',{headers:{Authorization:oldBasic}});assert.equal(old.status,401);assert.equal(old.headers.get('www-authenticate'),null);

  assert.equal((await fetch(base+'/api/albums')).status,401);
  assert.equal((await fetch(base+'/api/library')).status,401);
  assert.equal((await fetch(base+'/api/storage')).status,401);
  assert.equal((await fetch(base+'/api/storage',{headers:{Cookie:auth}})).status,403);
  assert.equal((await fetch(base+'/api/library/media/'+'a'.repeat(32)+'?kind=thumb')).status,401);
  assert.equal((await fetch(base+'/api/video-stream/'+'a'.repeat(32))).status,401);
  assert.equal((await fetch(base+'/api/video-stream/'+'a'.repeat(32),{headers:{Cookie:auth}})).status,404);
  assert.equal((await fetch(base+'/api/library',{headers:{Cookie:auth}})).status,403);
  assert.equal((await fetch(base+'/api/library/media/invalid?kind=thumb',{headers:{Cookie:auth}})).status,400);
  assert.equal((await fetch(base+'/api/library/media/'+'a'.repeat(32)+'?kind=qualities')).status,401);
  assert.equal((await fetch(base+'/api/library/media/'+'a'.repeat(32)+'?kind=hls&quality=invalid',{headers:{Cookie:auth}})).status,400);
  const catalog=await fetch(base+'/api/albums',{headers:{Cookie:auth}}).then(r=>r.json());
  assert.equal(catalog.available,false);
  assert.equal((await fetch(base+'/api/albums',{method:'POST',headers:{Cookie:auth},body:'{}'})).status,403);
  const logoutRejected=await fetch(base+'/logout',{method:'POST',headers:{Cookie:auth,Origin:'https://foreign.example'},redirect:'manual'});assert.equal(logoutRejected.status,403);
  const status=await fetch(base+'/api/status',{headers:{Cookie:auth}}).then(r=>r.json());assert.equal(status.engine,true);assert.equal(status.account,true);assert.equal(status.maxBytes,4*1024*1024*1024);
  const hugeStatus=await new Promise((resolve,reject)=>{
    const request=require('node:http').request(base+'/api/upload',{method:'POST',headers:{Cookie:auth,'X-Upload-Request':'1','X-File-Name':'video.mp4','Content-Length':String(4*1024*1024*1024+1)}},response=>{response.resume();response.on('end',()=>{resolve(response.statusCode);request.destroy();});});
    request.on('error',reject);request.flushHeaders();
  });
  assert.equal(hugeStatus,413);
  const call=(name,extra={})=>fetch(base+'/api/upload',{method:'POST',headers:{Cookie:auth,'X-Upload-Request':'1','X-File-Name':encodeURIComponent(name),...extra},body:Buffer.from('fake media')});
  assert.equal((await call('wrong.txt')).status,400);assert.equal((await call('file.jpg',{Origin:'https://wrong.example'})).status,403);
  const destination=(mode,target,label='')=>({'X-Album-Mode':mode,'X-Album-Target':encodeURIComponent(target),'X-Album-Label':encodeURIComponent(label)});
  const existingKey='AF1Qip_existingAlbum123',newKey='AF1Qip_newAlbumKey123';
  for(const [mode,target] of [['existing','https://example.com/album/'+existingKey],['existing','AF1Qip'],['existing','https://photos.google.com/share/'+existingKey],['new','AUTO'],['new','auto'],['new',existingKey],['new',''],['new','A\nB'],['unknown','any']])assert.equal((await call('file.jpg',destination(mode,target))).status,400);
  assert.equal((await call('file.jpg',{'X-Album-Mode':'existing','X-Album-Target':'%XX'})).status,400);
  const upload=async(name,expected,opts={},key=null,label)=>{
    const resp=await call(name,opts);assert.equal(resp.status,202);const start=await resp.json();let result;
    for(let j=0;j<30;j++){await pause(100);result=await fetch(base+'/api/jobs/'+start.id,{headers:{Cookie:auth}}).then(r=>r.json());if(result.state!=='sending')break;}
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
  const hist=await fetch(base+'/api/jobs',{headers:{Cookie:auth}}).then(r=>r.json());assert.equal(hist.length,8);
  const logout=await fetch(base+'/logout',{method:'POST',headers:{Cookie:auth,Origin:'null','Sec-Fetch-Site':'same-origin'},redirect:'manual'});assert.equal(logout.status,303);assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  assert.equal((await fetch(base+'/api/status',{headers:{Cookie:auth}})).status,401);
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
    setTimeout(fn){queueMicrotask(fn);},clearTimeout(){},setInterval(){},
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
  const viewerLinks=new Map();
  let blocked=false,offline=false,nativeHls=false;
  class Element {
    constructor(){this.value='';this.disabled=false;this.children=[];const classes=new Set();this.classList={toggle(c,on){if(on)classes.add(c);else classes.delete(c);},add(c){classes.add(c);},remove(c){classes.delete(c);},contains(c){return classes.has(c);}};}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    add(child){this.children.push(child);}
    addEventListener(){}
    focus(){}
    canPlayType(type){return nativeHls&&type==='application/vnd.apple.mpegurl'?'probably':'';}
  }
  const makePage=async(data=new Map())=>{
    const nodes=new Map([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],new Element()]));
    const e=id=>nodes.get(id);
    e('album-mode').value='normal';
    const localStorage={getItem(key){return data.get(key)||null;},setItem(key,value){if(blocked)throw Error('storage blocked');data.set(key,value);}};
    const events={};
    const document={getElementById:e,createElement:()=>new Element(),fullscreenElement:null,addEventListener(name,fn){events[name]=fn;},async exitFullscreen(){document.fullscreenElement=null;events.fullscreenchange?.();}};
    e('viewer-modal').requestFullscreen=async()=>{document.fullscreenElement=e('viewer-modal');events.fullscreenchange?.();};
    const context=vm.createContext({
      document,
      Option:class {constructor(label,value){this.label=label;this.value=value;}},
      localStorage,URL,
      fetch:async (url,opts)=>{
        if(url.startsWith('/api/storage')){
          return {ok:true,json:async()=>({state:'complete',items:4,photos:3,videos:1,totalBytes:6500000000,chargedBytes:1500000000,sizeKnown:3,chargedKnown:3,unparsed:0})};
        }
        if(url.includes('?kind=qualities'))return {ok:true,json:async()=>({qualities:[1080,720,480,360,240]})};
        if(url.startsWith('/api/library')){
          const id='a'.repeat(32),base='/api/library/media/'+id;
          return {ok:true,json:async()=>({items:[{id,title:'Vídeo privado',private:true,video:true,thumb:base+'?kind=thumb',src:base+'?kind=play',original:base+'?kind=original'}],next:null})};
        }
        if(url.startsWith('/api/album-view?')){
          const key=new URL(url,'https://gallery.example').searchParams.get('album');
          if(opts.method==='POST')viewerLinks.set(key,JSON.parse(opts.body).link);
          const base='https://lh3.googleusercontent.com/pw/videoTest123456';
          return {ok:true,json:async()=>viewerLinks.has(key)?{configured:true,items:[{id:'a'.repeat(24),thumb:base+'=w440-h320-c',src:base+'=dv',original:base+'=d',video:true,fallback:true}]}:{configured:false,items:[]}};
        }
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
      setTimeout(){return 1;},clearTimeout(){},setInterval(){},
    });
    vm.runInContext(script,context);
    await new Promise(r=>setImmediate(r));
    e('album-mode').value='existing';e('album-mode').onchange();
    return {e,document,events,dest:()=>vm.runInContext('destination()',context)};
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
  page.e('nav-storage').onclick();
  await new Promise(r=>setImmediate(r));
  assert.equal(page.e('storage-page').hidden,false);
  assert.equal(page.e('storage-bytes').textContent,'6,5 GB');
  assert.equal(page.e('storage-charged').textContent,'1,5 GB');
  assert.equal(page.e('storage-count').textContent,'4');
  assert.match(page.e('storage-size-note').textContent,/Soma parcial/);
  page.e('nav-photos').onclick();
  await new Promise(r=>setImmediate(r));
  assert.equal(page.e('photos-page').hidden,false);
  assert.equal(page.e('library-grid').children.length,1);
  page.e('library-grid').children[0].onclick();
  const privateVideo=page.e('viewer-content').children[0];
  assert.match(privateVideo.src,/kind=play$/);
  assert.equal(privateVideo.controls,false);
  page.e('viewer-close').onclick();
  // Private library prefers HLS and still falls back to direct links.
  nativeHls=true;
  page.e('library-grid').children[0].onclick();
  const privateHls=page.e('viewer-content').children[0];
  assert.equal(privateHls.src,'/api/library/media/'+'a'.repeat(32)+'?kind=hls');
  page.e('video-play').onclick();
  privateHls.onerror();
  const privateFallback=page.e('viewer-content').children[0];
  assert.match(privateFallback.src,/kind=play$/);
  let privateStarted=false;privateFallback.play=()=>{privateStarted=true;return Promise.resolve();};
  privateFallback.duration=120;privateFallback.paused=true;privateFallback.onloadedmetadata();
  assert.equal(privateStarted,true);
  page.e('viewer-close').onclick();
  page.e('library-grid').children[0].onclick();
  page.e('video-play').onclick();
  for(const kind of ['hls','play','original']){
    const candidate=page.e('viewer-content').children[0];
    assert.ok(candidate.src.endsWith('kind='+kind));candidate.onerror();
  }
  const compatibility=page.e('viewer-content').children[0];
  assert.match(compatibility.src,/kind=hls-proxy$/);
  let compatibleStarted=false;compatibility.play=()=>{compatibleStarted=true;return Promise.resolve();};
  compatibility.duration=120;compatibility.paused=true;compatibility.onloadedmetadata();
  assert.equal(compatibleStarted,true);assert.equal(page.e('video-seek').disabled,false);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(page.e('video-quality').children.map(x=>x.value),['auto','1080','720','480','360','240','original']);
  compatibility.currentTime=42;compatibility.volume=.4;compatibility.paused=false;
  page.e('video-quality').value='480';page.e('video-quality').onchange();
  const selected=page.e('viewer-content').children[0];
  assert.match(selected.src,/kind=hls-proxy&quality=480$/);
  let resumed=false;selected.play=()=>{resumed=true;return Promise.resolve();};
  selected.duration=120;selected.paused=true;selected.videoWidth=854;selected.videoHeight=480;selected.onloadedmetadata();
  assert.equal(resumed,true);assert.equal(selected.currentTime,42);assert.equal(selected.volume,.4);
  assert.equal(page.e('video-quality').value,'480');assert.match(page.e('video-resolution').textContent,/854 × 480/);
  page.e('video-quality').value='1080';page.e('video-quality').onchange();
  for(const kind of ['hls-proxy','hls']){
    const candidate=page.e('viewer-content').children[0];assert.ok(candidate.src.endsWith('kind='+kind+'&quality=1080'));candidate.onerror();
  }
  const recovered=page.e('viewer-content').children[0];assert.match(recovered.src,/kind=hls-proxy&quality=480$/);
  recovered.duration=120;recovered.paused=true;recovered.onloadedmetadata();
  assert.equal(recovered.currentTime,42);assert.equal(page.e('video-quality').value,'480');
  page.e('viewer-close').onclick();nativeHls=false;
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
  await actions.children[2].onclick();
  assert.equal(page.e('viewer-page').hidden,false);
  assert.equal(page.e('viewer-config').hidden,false);
  page.e('viewer-link').value='https://photos.app.goo.gl/ShareExample';
  await page.e('viewer-save').onclick();
  assert.equal(page.e('viewer-config').hidden,true);
  assert.equal(page.e('viewer-grid').children.length,1);
  page.e('viewer-grid').children[0].onclick();
  const video=page.e('viewer-content').children[0];
  assert.equal(video.controls,false);
  assert.match(html,/player-fullscreen #viewer-content video[^}]*width:100%;height:100%/);
  assert.match(video.src,/=m22$/);
  assert.equal(page.e('video-controls').hidden,false);
  video.duration=150;video.currentTime=0;video.videoWidth=1280;video.videoHeight=720;video.paused=true;
  video.onloadedmetadata();
  assert.equal(page.e('video-seek').disabled,false);
  assert.equal(page.e('video-duration').textContent,'2:30');
  page.e('video-volume').value='0.4';page.e('video-volume').oninput();
  assert.equal(video.volume,0.4);assert.equal(video.muted,false);
  page.e('video-mute').onclick();assert.equal(video.muted,true);
  page.e('video-mute').onclick();assert.equal(video.muted,false);
  assert.equal(video.volume,0.4);
  page.e('video-seek').value='45';page.e('video-seek').oninput();page.e('video-seek').onchange();
  assert.equal(video.currentTime,45);
  await page.e('video-fullscreen').onclick();
  assert.equal(page.document.fullscreenElement,page.e('viewer-modal'));
  assert.equal(page.e('viewer-modal').classList.contains('player-fullscreen'),true);
  assert.equal(page.e('viewer-content').children[0],video);assert.equal(video.currentTime,45);
  assert.equal(page.e('video-fullscreen').textContent,'Sair da tela cheia');
  await page.e('video-fullscreen').onclick();
  assert.equal(page.document.fullscreenElement,null);
  assert.equal(page.e('viewer-modal').classList.contains('player-fullscreen'),false);
  assert.equal(video.currentTime,45);assert.equal(page.e('viewer-modal').hidden,false);
  // Browser-native Escape exits fullscreen without closing the video.
  await page.e('video-fullscreen').onclick();await page.document.exitFullscreen();
  assert.equal(page.e('viewer-modal').classList.contains('player-fullscreen'),false);
  assert.equal(page.e('viewer-modal').hidden,false);
  // Restricted browser still fills the viewport with the enlarged player.
  page.e('viewer-modal').requestFullscreen=async()=>{throw Error('denied');};
  await page.e('video-fullscreen').onclick();
  assert.equal(page.e('viewer-modal').classList.contains('player-fullscreen'),true);
  await page.e('video-fullscreen').onclick();
  assert.equal(page.e('viewer-modal').classList.contains('player-fullscreen'),false);
  assert.equal(video.currentTime,45);
  page.e('video-forward').onclick();assert.equal(video.currentTime,55);
  page.e('video-quality').value='1080';page.e('video-quality').onchange();
  let hd=page.e('viewer-content').children[0];assert.match(hd.src,/=m37$/);
  hd.duration=150;hd.currentTime=0;hd.videoWidth=1920;hd.videoHeight=1080;hd.paused=true;hd.onloadedmetadata();
  assert.equal(hd.currentTime,55);
  assert.equal(hd.controls,false);assert.equal(hd.volume,0.4);
  assert.match(page.e('video-resolution').textContent,/1920 × 1080/);
  page.e('video-quality').value='360';page.e('video-quality').onchange();
  const low=page.e('viewer-content').children[0];assert.match(low.src,/=m18$/);low.onerror();
  hd=page.e('viewer-content').children[0];assert.match(hd.src,/=m37$/);hd.duration=150;hd.currentTime=0;hd.paused=true;hd.onloadedmetadata();
  assert.equal(hd.currentTime,55);assert.equal(hd.controls,false);assert.equal(hd.volume,0.4);assert.equal(page.e('video-quality').value,'1080');
  assert.match(page.e('viewer-player-note').textContent,/indisponível/);

  // If the shared transcoded versions fail, keep the play request and use
  // only the server-registered fallback, not an arbitrary media key.
  page.e('viewer-close').onclick();
  page.e('viewer-grid').children[0].onclick();
  page.e('video-play').onclick();
  for(const suffix of ['=m22','=m37','=m18']){
    const candidate=page.e('viewer-content').children[0];assert.ok(candidate.src.endsWith(suffix));
    candidate.onerror();
  }
  const authenticated=page.e('viewer-content').children[0];
  assert.equal(authenticated.src,'/api/album-video/'+'a'.repeat(24)+'?kind=play');
  let started=false;
  authenticated.play=()=>{started=true;return Promise.resolve();};
  authenticated.duration=150;authenticated.paused=true;authenticated.currentTime=0;
  authenticated.onloadedmetadata();
  assert.equal(started,true);
  assert.equal(page.e('video-seek').disabled,false);
  assert.equal(page.e('viewer-modal').hidden,false);
  page.e('viewer-close').onclick();
  assert.equal(page.e('viewer-modal').hidden,true);
  assert.equal(page.e('video-controls').hidden,true);
  page.e('viewer-back').onclick();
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


test('shared album viewer validates redirects, identifies video metadata and paginates',async()=>{
  const {shareUrl,firstPage,nextPage,getVideoKey}=require('./shared-viewer');
  const id='AF1Qip_sharedAlbum123',url='https://photos.google.com/share/'+id+'?key=secretKey123';
  const short='https://photos.app.goo.gl/ShareExample';
  const photo=['photo',['https://lh3.googleusercontent.com/pw/photoTest123456',640,480]];
  const video=['AF1Qip_sharedVideo111',['https://lh3.googleusercontent.com/pw/videoTest123456',1280,720],null,{'76647426':[20000]}];
  const next=['photo2',['https://lh3.googleusercontent.com/pw/secondPhoto12345',640,480]];
  const cursor='AH_uQ_testcursor1234567890123456789';
  const payload=[null,[photo,video],cursor,[id,'Álbum de teste']];
  const html='<html><script>AF_initDataCallback({key:"ds:1",data:'+JSON.stringify(payload)+',sideChannel: {}})</script><script>{"FdrFJe":"123","bl":"boq_photosuiserver_20261201.00"}</script></html>';
  const fetcher=async(u,opts)=>{
    if(u===short){assert.equal(opts.redirect,'manual');return new Response(null,{status:302,headers:{location:url}});}
    if(u===url)return new Response(html);
    assert.match(u,/^https:\/\/photos.google.com\/_\/PhotosUi\/data\/batchexecute\?/);
    const data=JSON.parse(opts.body.get('f.req'));
    assert.deepEqual(JSON.parse(data[0][0][1]),[id,cursor,null,'secretKey123']);
    return new Response(")]}'\n\n"+JSON.stringify([['wrb.fr','snAcKc',JSON.stringify([null,[next],null,[id,'Álbum de teste']])]]));
  };
  for(const bad of ['http://photos.app.goo.gl/ShareExample','https://photos.app.goo.gl.evil.test/ShareExample','https://photos.google.com/album/'+id,'https://user@photos.app.goo.gl/ShareExample','http://127.0.0.1/'])assert.throws(()=>shareUrl(bad));
  const page=await firstPage(id,short,fetcher);
  assert.equal(page.items.length,2);assert.equal(page.items[0].video,false);assert.equal(page.items[1].video,true);assert.match(page.items[1].src,/=dv$/);
  assert.ok(page.next);assert.ok(!JSON.stringify(page).includes('secretKey123'));assert.ok(!JSON.stringify(page).includes('AF1Qip_sharedVideo111'));assert.equal(page.items[1].fallback,true);assert.equal(getVideoKey(page.items[1].id),'AF1Qip_sharedVideo111');assert.equal(getVideoKey(page.items[0].id),null);
  const second=await nextPage(id,page.next,fetcher);assert.equal(second.items.length,1);assert.equal(second.next,null);
  await assert.rejects(()=>nextPage('AF1Qip_otherAlbum123',page.next,fetcher));
  await assert.rejects(()=>firstPage(id,short,async()=>new Response(null,{status:302,headers:{location:'http://127.0.0.1/'}})));
  await assert.rejects(()=>firstPage(id,url,async()=>new Response('<html>Access denied</html>')));
});






test('private account library reads authorized media, pagination, thumbnails and safe download links',async()=>{
 const {createReader,selectedCredential,parsePage,parseDownload,encode,wire,validateManifest}=require('./library-reader');
 const config='account:\n    credentials:\n    - Email=owner%40example.test&Token=privateTestToken&androidId=123&lang=en_US\n    selected: owner@example.test\n';
 assert.equal(selectedCredential(config).get('Token'),'privateTestToken');
 assert.throws(()=>selectedCredential(config.replace('androidId=123','androidId=123&token_binding_alias=ignored')),/vinculada/);
 const now=Date.now();
 const row=(n,video=false,extra={})=>({'1':'AF1Qip_testMediaKey'+String(n).padStart(3,'0'),'2':{'4':video?'video.mp4':'photo.jpg','7':now,...extra},'5':video?{'3':{'4':{'1':1000}}}:{'2':{}}});
 const raw=encode({'1':{'1':'opaqueUpstreamCursor','2':[...Array.from({length:65},(_,i)=>row(i,i===0)),row(99,false,{'29':{'1':1}}),row(98,false,{'16':{'3':1}}),row(97,false,{'39':{'1':1}})]}});
 assert.equal(parsePage(raw).items.length,65);
 assert.equal(parsePage(raw).items[0].video,true);
 let calls=0,authCalls=0;
 const reader=createReader('unused',{readConfig:async()=>config,clock:()=>now,fetcher:async(url,opts)=>{
  if(url==='https://android.googleapis.com/auth'){
   authCalls++;assert.equal(opts.body.get('Token'),'privateTestToken');
   return new Response('Auth=privateAccessToken\nExpiry='+Math.floor(now/1000+3600));
  }
  assert.equal(opts.headers.Authorization,'Bearer privateAccessToken');
  if(url.includes('18047484249733410717')){
   calls++;
   if(calls===1)return new Response(raw);
   const root=wire(wire(opts.body).get(1)[0]);assert.equal(root.get(4)[0].toString(),'opaqueUpstreamCursor');
   return new Response(encode({'1':{'2':[row(100),row(101,true)]}}));
  }
  if(url.startsWith('https://ap2.googleusercontent.com/gpa/'))return new Response(Buffer.from('mockjpeg'),{headers:{'Content-Type':'image/jpeg'}});
  if(url.includes('%3Dmm%2Chls-vm')){assert.equal(opts.method,'POST');return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nhttps://rr1.googlevideo.com/playlist?signature=mock');}
  assert.match(url,/PhotosPrepareDownload$/);
  return new Response(encode({'1':{'5':{'2':{'5':'https://video-downloads.googleusercontent.com/example?signature=1','6':'https://video-downloads.googleusercontent.com/original?signature=2'}}}}));
 }});
 const first=await reader.page();assert.equal(first.items.length,60);assert.ok(first.next);assert.ok(!JSON.stringify(first).includes('privateAccessToken'));assert.ok(!JSON.stringify(first).includes('opaqueUpstreamCursor'));assert.ok(!JSON.stringify(first).includes('AF1Qip_testMediaKey'));
 const second=await reader.page(first.next);assert.equal(second.items.length,7);assert.equal(second.next,null);assert.equal(authCalls,1);assert.equal(calls,2);
 assert.equal((await reader.image(first.items[0].id,false)).type,'image/jpeg');
 assert.match(await reader.link(first.items[0].id,false),/^https:\/\/video-downloads\.googleusercontent\.com\//);
 await assert.rejects(()=>reader.image('not-registered',false));
 assert.match(await reader.linkForKey('AF1Qip_sharedVideo111',true),/original\?signature=2$/);
 await assert.rejects(()=>reader.linkForKey('https://evil.example/',false));
 assert.match(await reader.manifestForKey('AF1Qip_sharedVideo111'),/#EXTM3U/);
 assert.match(await reader.manifest(first.items[0].id),/#EXTM3U/);
 await assert.rejects(()=>reader.manifest(first.items[1].id),/não é vídeo/);
 await assert.rejects(()=>reader.manifest('f'.repeat(32)),/expirado/);
 assert.throws(()=>validateManifest('#EXTM3U\nhttps://evil.example/playlist','https://lh3.googleusercontent.com/'));
 assert.throws(()=>parseDownload(encode({'1':{'5':{'2':{'5':'https://evil.example/download'}}}})));
});



test('storage scan totals every unique readable item, includes archived items, excludes trash and marks missing sizes',async()=>{
 const {createReader,encode,wire}=require('./library-reader');
 const config='account:\n    credentials:\n    - Email=test%40example.test&Token=mockToken\n    selected: test@example.test\n';
 const now=Date.now();
 const row=(n,meta={},video=false)=>({'1':'AF1Qip_storageItem'+String(n).padStart(3,'0'),'2':{'4':video?'video.mp4':'photo.jpg',...meta},'5':video?{'3':{}}:{'2':{}}});
 const a=row(1,{'10':3000000000,'35':{'3':2}},true), b=row(2,{'10':1000000000,'35':{'2':500000000}}), archived=row(3,{'10':2500000000,'35':{'2':1000000000},'29':{'1':1}});
 const missing=row(4),trash=row(5,{'10':9999999999,'16':{'3':1}}),locked=row(6,{'10':9999999999,'39':{'1':1}});
 let calls=0,progress=[];
 const reader=createReader('unused',{readConfig:async()=>config,clock:()=>now,fetcher:async(url,opts)=>{
   if(url==='https://android.googleapis.com/auth')return new Response('Auth=mockAccessToken\nExpiry='+Math.floor(now/1000+3600));
   assert.match(url,/18047484249733410717$/);
   assert.equal(opts.headers.Authorization,'Bearer mockAccessToken');
   calls++;
   if(calls===1)return new Response(encode({'1':{'1':'nextStoragePage','2':[a,b,trash]}}));
   const root=wire(wire(opts.body).get(1)[0]);
   assert.equal(root.get(4)[0].toString(),'nextStoragePage');
   return new Response(encode({'1':{'2':[a,archived,missing,locked]}}));
 }});
 const result=await reader.scanStorage(x=>progress.push(x));
 assert.equal(result.state,'complete');assert.equal(result.pages,2);assert.equal(result.items,4);
 assert.equal(result.totalBytes,6500000000);assert.equal(result.chargedBytes,1500000000);
 assert.equal(result.sizeKnown,3);assert.equal(result.chargedKnown,3);
 assert.equal(result.photos,3);assert.equal(result.videos,1);assert.equal(progress[0].state,'running');
 assert.equal(progress.at(-1).state,'complete');
 assert.ok(!JSON.stringify(result).includes('AF1Qip_storageItem'));
 const limited=createReader('unused',{readConfig:async()=>config,clock:()=>now,fetcher:async(url)=>url.includes('/auth')?new Response('Auth=mockAccessToken\nExpiry='+Math.floor(now/1000+3600)):new Response(encode({'1':{'1':'sameCursor','2':[a]}}))});
 const partial=await limited.scanStorage(()=>{});assert.equal(partial.state,'partial');assert.equal(partial.items,1);assert.equal(partial.totalBytes,3000000000);
});

test('same-origin HLS fallback proxies only registered playlists and streams byte ranges without buffering',async()=>{
 const {createVideoProxy}=require('./video-proxy');
 const http=require('node:http');
 let clock=0,requests=[];
 const upstream='https://rr1.googlevideo.com/';
 const master='#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="'+upstream+'audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n'+upstream+'variant.m3u8';
 const playlist='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nsegment.mp4?sig=mock\n#EXT-X-ENDLIST';
 const proxy=createVideoProxy({clock:()=>clock,fetcher:async(u,o)=>{
   requests.push({u,o});
   assert.equal(o.redirect,'manual');assert.equal(o.headers.Authorization,undefined);
   if(u===upstream+'variant.m3u8')return new Response(playlist,{headers:{'Content-Type':'application/vnd.apple.mpegurl'}});
   if(u===upstream+'audio.m3u8')return new Response('#EXTM3U\n#EXTINF:4,\naudio.mp4');
   if(u===upstream+'segment.mp4?sig=mock')return new Response(Buffer.from('test'),{status:206,headers:{'Content-Type':'video/mp4','Content-Range':'bytes 0-3/100','Content-Length':'4','Accept-Ranges':'bytes'}});
   if(u===upstream+'bad.mp4')return new Response(null,{status:302,headers:{Location:'https://evil.example/exfiltrate'}});
   throw Error('Unexpected fetch');
 }});
 const server=http.createServer((req,res)=>proxy.serve(req,res,req.url.split('/').at(-1).replace(/\.m3u8$/,'')));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 try{
   const rewritten=proxy.rewrite(master,upstream);
   assert.ok(!rewritten.includes('googlevideo.com'));assert.match(rewritten,/URI="\/api\/video-stream\/[a-f0-9]{32}\.m3u8"/);
   const variant=rewritten.split('\n').at(-1);
   const response=await fetch(base+variant);assert.equal(response.status,200);
   const media=await response.text();assert.ok(!media.includes('sig=mock'));assert.match(media,/URI="\/api\/video-stream\/[a-f0-9]{32}"/);
   const segment=media.split('\n').find(l=>l.startsWith('/api/'));
   const result=await fetch(base+segment,{headers:{Range:'bytes=0-3'}});
   assert.equal(result.status,206);assert.equal(result.headers.get('content-range'),'bytes 0-3/100');assert.equal(await result.text(),'test');assert.equal(requests.at(-1).o.headers.Range,'bytes=0-3');
   const malformed=await fetch(base+segment,{headers:{Range:'bytes=0-1,4-5'}});assert.equal(malformed.status,416);
   const bad=proxy.rewrite('#EXTM3U\n#EXTINF:4,\n'+upstream+'bad.mp4',upstream).split('\n').at(-1);
   assert.equal((await fetch(base+bad)).status,502);assert.ok(!requests.some(x=>x.u.includes('evil.example')));
   assert.throws(()=>proxy.rewrite('#EXTM3U\nhttps://evil.example/playlist',upstream),/inválido/);
   assert.equal((await fetch(base+'/api/video-stream/'+'f'.repeat(32))).status,404);
   assert.match(await proxy.probe(master),/playlist HTTP 200; segmento HTTP 206; CORS restrito; mídia sim/);
   clock=7*60*60*1000;
   assert.equal((await fetch(base+segment)).status,404);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});

test('HLS quality choices use actual variant resolutions and keep audio renditions',()=>{
 const {manifestQualities,selectManifestQuality,validateManifest}=require('./library-reader');
 const {createVideoProxy}=require('./video-proxy');
 const base='https://rr1.googlevideo.com/';
 const raw=validateManifest([
  '#EXTM3U','#EXT-X-VERSION:6',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360,AUDIO="a"','360.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1300000,RESOLUTION=1280x720,AUDIO="a"','720-landscape.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=720x1280,AUDIO="a"','720-portrait.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="a"','1080.m3u8',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,RESOLUTION=1280x720,URI="iframe.m3u8"'
 ].join('\n'),base);
 assert.deepEqual(manifestQualities(raw),[1080,720,360]);
 const selected=selectManifestQuality(raw,720);
 assert.match(selected,/audio\.m3u8/);assert.match(selected,/720-landscape/);assert.match(selected,/720-portrait/);
 assert.doesNotMatch(selected,/360\.m3u8|1080\.m3u8|iframe\.m3u8/);
 assert.deepEqual(manifestQualities(selected),[720]);assert.equal(selectManifestQuality(raw,null),raw);
 assert.throws(()=>selectManifestQuality(raw,480),/indisponível/);
 const proxied=createVideoProxy().rewrite(selected,base);
 assert.deepEqual(manifestQualities(proxied),[720]);assert.equal((proxied.match(/\/api\/video-stream\//g)||[]).length,3);
});

test('login cookie survives restart with the configured secret, expires, and limits password guesses',async()=>{
 const {createAuth}=require('./auth');
 const http=require('node:http');
 let now=Date.now();
 const opts={password:'test-pass',sessionSecret:'fixed-test-secret',externalUrl:'https://gallery.example',clock:()=>now};
 async function start(){
  const auth=createAuth(opts);
  const server=http.createServer(async(req,res)=>{
   const url=new URL(req.url,'http://localhost');
   if(await auth.handle(req,res,url))return;
   if(auth.authorize(req,res,url)){res.writeHead(200);res.end('private');}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  return {base:'http://127.0.0.1:'+server.address().port,close:()=>{server.closeAllConnections();return new Promise(r=>server.close(r));}};
 }
 let a=await start(),b;
 const login=(service,pass,remember=true)=>fetch(service.base+'/login',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/x-www-form-urlencoded',Origin:'https://gallery.example'},body:new URLSearchParams({username:'owner',password:pass,...(remember?{remember:'yes'}:{})})});
 try{
  const r=await login(a,'test-pass');const set=r.headers.get('set-cookie');assert.match(set,/; Secure(?:;|$)/);assert.match(set,/HttpOnly/);
  const cookie=set.split(';')[0];b=await start();
  assert.equal((await fetch(b.base+'/private',{headers:{Cookie:cookie}})).status,200);
  const normal=await login(b,'test-pass',false);assert.doesNotMatch(normal.headers.get('set-cookie'),/Max-Age/);
  now+=13*60*60*1000;
  assert.equal((await fetch(b.base+'/private',{headers:{Cookie:normal.headers.get('set-cookie').split(';')[0]}})).status,401);
  assert.equal((await fetch(b.base+'/private',{headers:{Cookie:cookie}})).status,200);
  now+=7*24*60*60*1000;
  assert.equal((await fetch(b.base+'/private',{headers:{Cookie:cookie}})).status,401);
  for(let i=0;i<8;i++)assert.equal((await login(b,'bad')).status,303);
  assert.equal((await login(b,'test-pass')).status,429);
  now+=11*60*1000;
  assert.equal((await login(b,'test-pass')).status,303);
 }finally{await a.close();if(b)await b.close();}
});
