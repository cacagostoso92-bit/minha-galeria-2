const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const albumStore=require('./album-store');
const viewer=require('./shared-viewer');
const {createReader,googleMediaUrl,manifestQualities,selectManifestQuality}=require('./library-reader');
const {createVideoProxy}=require('./video-proxy');
const videoProxy=createVideoProxy();

const password=process.env.APP_PASSWORD;
const bin=process.env.GOTOHP_BIN || path.join(__dirname,'.bin','gotohp-cli');
const config=process.env.GOTOHP_CONFIG_PATH || '/etc/secrets/gotohp.config';
const library=createReader(config);
let firstLibrary=null,libraryInFlight=null;
async function libraryFirst(refresh=false){
  if(libraryInFlight)return libraryInFlight;
  if(!refresh&&firstLibrary&&Date.now()-firstLibrary.time<60000)return firstLibrary.data;
  libraryInFlight=library.page().then(data=>{firstLibrary={data,time:Date.now()};return data;}).finally(()=>{libraryInFlight=null;});
  return libraryInFlight;
}
const maxBytes=4*1024*1024*1024;
const reserveBytes=128*1024*1024;
const jobs=new Map();
let busy=false;
const mediaExt=new Set(['.jpg','.jpeg','.png','.gif','.webp','.heic','.heif','.avif','.bmp','.tif','.tiff','.dng','.mp4','.mov','.m4v','.webm','.avi','.mkv','.mpg','.mpeg','.3gp','.mts','.m2ts']);
const originHeader=req=>!req.headers.origin || (process.env.RENDER_EXTERNAL_URL ? req.headers.origin===process.env.RENDER_EXTERNAL_URL : ['http://'+req.headers.host,'https://'+req.headers.host].includes(req.headers.origin));
function json(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));}
function security(res){res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: https://*.googleusercontent.com; media-src 'self' blob: https://*.googleusercontent.com https://*.googlevideo.com; connect-src 'self' https://*.googleusercontent.com https://*.googlevideo.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");}
function authenticated(req,res){
  if(!password){json(res,503,{error:'Configure APP_PASSWORD no Render.'});return false;}
  const a=Buffer.from(req.headers.authorization||''),b=Buffer.from('Basic '+Buffer.from('owner:'+password).toString('base64'));
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b)){
    res.writeHead(401,{'WWW-Authenticate':'Basic realm="Minha Galeria"'});res.end('Login necessário');return false;
  }
  return true;
}
function readiness(){return {engine:fs.existsSync(bin),account:fs.existsSync(config),busy,maxBytes};}
function safeName(input){
  const decoded=decodeURIComponent(String(input||''));
  const name=path.basename(decoded.replace(/\\/g,'/')).replace(/[\u0000-\u001f\u007f]/g,'_');
  const ext=path.extname(name).toLowerCase();
  if(!mediaExt.has(ext)||name.length>200||!name)throw Error('Tipo de arquivo não suportado ou nome inválido.');
  return name;
}
const albumKeyPattern=/^AF1Qip[A-Za-z0-9_-]{4,300}$/;
function parseAlbumKey(value){
  if(albumKeyPattern.test(value))return value;
  try{
    const url=new URL(value);
    const match=url.pathname.match(/^\/(?:u\/\d+\/)?album\/(AF1Qip[A-Za-z0-9_-]{4,300})\/?$/);
    if(url.protocol==='https:'&&url.hostname==='photos.google.com'&&!url.username&&!url.password&&!url.port&&match)return match[1];
  }catch{}
  throw Error('Use o link completo do álbum do Google Fotos ou seu ID AF1Qip...');
}
function albumText(raw){
  let value;
  try{value=decodeURIComponent(String(raw||'')).trim();}catch{throw Error('Nome ou link de álbum inválido.');}
  if(value.length>500||/[\u0000-\u001f\u007f]/.test(value))throw Error('Nome ou link de álbum inválido.');
  return value;
}
function parseAlbum(headers){
  const mode=headers['x-album-mode']||'normal';
  if(mode==='normal')return {mode,label:'Biblioteca'};
  const target=albumText(headers['x-album-target']);
  if(mode==='existing'){
    const key=parseAlbumKey(target);
    const label=albumText(headers['x-album-label']);
    if(label.length>150)throw Error('Nome do álbum muito longo.');
    return {mode,target:key,label:label||'Álbum '+key.slice(0,14)+'…'};
  }
  if(mode==='new'){
    if(!target||target.length>150||/^AUTO$/i.test(target)||target.startsWith('AF1Qip'))throw Error('Informe um nome de álbum válido (até 150 caracteres, diferente de AUTO ou de um ID AF1Qip).');
    return {mode,target,label:target};
  }
  throw Error('Destino do envio inválido.');
}
async function catalogRequest(req,res){
  if(req.method==='GET'){
    try{return json(res,200,{available:albumStore.available(),albums:await albumStore.list()});}
    catch{return json(res,503,{error:'Não foi possível carregar os álbuns salvos no servidor.'});}
  }
  if(!originHeader(req)||req.headers['x-album-request']!=='1')return json(res,403,{error:'Solicitação inválida.'});
  if(!albumStore.available())return json(res,503,{error:'Catálogo permanente indisponível.'});
  let total=0,parts=[];
  try{
    for await(const chunk of req){total+=chunk.length;if(total>256*1024)return json(res,413,{error:'Cadastro muito grande.'});parts.push(chunk);}
    const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
    if(!Array.isArray(body.albums)||body.albums.length>200||typeof body.overwrite!=='boolean')throw Error();
    const albums=new Map();
    for(const a of body.albums){
      if(!a||typeof a.key!=='string'||!albumKeyPattern.test(a.key)||typeof a.label!=='string'||!a.label.trim()||a.label.length>150||/[\u0000-\u001f\u007f]/.test(a.label))throw Error();
      albums.set(a.key,{key:a.key,label:a.label.trim()});
    }
    try{return json(res,200,{available:true,albums:await albumStore.save([...albums.values()],body.overwrite)});}
    catch{return json(res,503,{error:'Não foi possível salvar o álbum no servidor.'});}
  }catch{return json(res,400,{error:'Cadastro de álbum inválido.'});}
}
async function albumViewRequest(req,res,url){
  if(!originHeader(req)||req.headers['x-album-request']!=='1')return json(res,403,{error:'Solicitação inválida.'});
  const key=url.searchParams.get('album')||'';
  if(!albumKeyPattern.test(key))return json(res,400,{error:'Álbum inválido.'});
  if(!albumStore.available())return json(res,503,{error:'Catálogo permanente indisponível.'});
  let row;
  try{row=await albumStore.getShare(key);}catch{return json(res,503,{error:'Não foi possível consultar o catálogo.'});}
  if(!row)return json(res,404,{error:'Cadastre o álbum antes de visualizá-lo.'});
  if(req.method==='GET'){
    if(!row.share_url)return json(res,200,{configured:false,items:[]});
    try{
      const token=url.searchParams.get('page');
      return json(res,200,token?await viewer.nextPage(key,token):await viewer.firstPage(key,row.share_url));
    }catch{return json(res,502,{error:'Não foi possível carregar o álbum. Atualize ou confira o link de compartilhamento.',configured:true});}
  }
  let link;
  try{
    let length=0;const chunks=[];
    for await(const chunk of req){length+=chunk.length;if(length>4096)return json(res,413,{error:'Link muito grande.'});chunks.push(chunk);}
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    link=viewer.shareUrl(data.link);
  }catch{return json(res,400,{error:'Cole um link de compartilhamento photos.app.goo.gl ou photos.google.com/share/… válido.'});}
  let page;
  try{page=await viewer.firstPage(key,link);}catch{return json(res,502,{error:'O link não abriu um álbum compartilhado reconhecível. Verifique se ele funciona sem login no Google.'});}
  try{if(!await albumStore.saveShare(key,link))return json(res,404,{error:'Álbum não encontrado.'});}
  catch{return json(res,503,{error:'Não foi possível salvar o link no catálogo.'});}
  return json(res,200,page);
}
let storageSummary={state:'idle',items:0,pages:0};
let storageScan=null;
function startStorageScan(){
  if(storageScan)return;
  storageSummary={state:'running',items:0,pages:0};
  storageScan=library.scanStorage(progress=>{storageSummary=progress;}).then(result=>{
    storageSummary=result;
    console.log('Resumo de armazenamento: '+result.state+'; '+result.items+' itens analisados; '+result.sizeKnown+' tamanhos informados; '+result.chargedKnown+' cotas informadas.');
  },()=>{storageSummary={state:'error',reason:'Não foi possível consultar o armazenamento. Tente atualizar.'};}).finally(()=>{storageScan=null;});
}
function storageRequest(req,res,url){
  if(!originHeader(req)||req.headers['x-album-request']!=='1')return json(res,403,{error:'Solicitação inválida.'});
  if(!storageScan&&(storageSummary.state==='idle'||url.searchParams.get('refresh')==='1'||(storageSummary.state==='complete'&&Date.now()-storageSummary.updatedAt>10*60*1000)))startStorageScan();
  return json(res,200,storageSummary);
}
async function libraryRequest(req,res,url){
  if(!originHeader(req)||req.headers['x-album-request']!=='1')return json(res,403,{error:'Solicitação inválida.'});
  try{
    const cursor=url.searchParams.get('page');
    if(cursor&&!/^[a-f0-9-]{36}$/.test(cursor))return json(res,400,{error:'Página inválida.'});
    return json(res,200,cursor?await library.page(cursor):await libraryFirst(url.searchParams.get('refresh')==='1'));
  }catch{return json(res,502,{error:'Não foi possível consultar a biblioteca do Google Fotos. Confira a conta do GoToHP e tente Atualizar.'});}
}
let libraryImages=0;
const libraryImageQueue=[];
async function reserveLibraryImage(req){
  if(libraryImages>=8){
    if(libraryImageQueue.length>=100)throw Error('Fila cheia');
    await new Promise(resolve=>libraryImageQueue.push(resolve));
  }else libraryImages++;
  if(req.destroyed){releaseLibraryImage();throw Error('Solicitação encerrada');}
}
function releaseLibraryImage(){const next=libraryImageQueue.shift();if(next)next();else libraryImages--;}

async function respondManifest(res,url,kind,getManifest){
  const rawQuality=url.searchParams.get('quality');
  if(rawQuality!==null&&(!/^[1-9]\d{1,4}$/.test(rawQuality)||Number(rawQuality)>16384))return json(res,400,{error:'Qualidade inválida.'});
  let manifest=await getManifest();
  if(kind==='qualities')return json(res,200,{qualities:manifestQualities(manifest)});
  if(rawQuality!==null){
    const quality=Number(rawQuality);
    if(!manifestQualities(manifest).includes(quality))return json(res,404,{error:'Qualidade indisponível neste vídeo.'});
    manifest=selectManifestQuality(manifest,quality);
  }
  if(kind==='hls-proxy')manifest=videoProxy.rewrite(manifest,'https://lh3.googleusercontent.com/');
  res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Cache-Control':'no-store'});return res.end(manifest);
}
async function libraryMedia(req,res,url){
  const id=url.pathname.split('/').at(-1),kind=url.searchParams.get('kind');
  if(!/^[a-f0-9]{32}$/.test(id)||!['thumb','photo','play','original','hls','hls-proxy','qualities'].includes(kind))return json(res,400,{error:'Mídia inválida.'});
  try{
    if(['hls','hls-proxy','qualities'].includes(kind))return await respondManifest(res,url,kind,()=>library.manifest(id));
    if(kind==='play'||kind==='original'){
      const target=await library.link(id,kind==='original');
      res.writeHead(302,{Location:target});return res.end();
    }
    await reserveLibraryImage(req);
    try{const image=await library.image(id,kind==='photo');res.writeHead(200,{'Content-Type':image.type,'Content-Length':image.bytes.length});return res.end(image.bytes);}
    finally{releaseLibraryImage();}
  }catch{return json(res,502,{error:'O Google não disponibilizou esta mídia. Atualize a biblioteca.'});}
}
async function albumVideo(req,res,url){
  const id=url.pathname.split('/').at(-1),kind=url.searchParams.get('kind');
  if(!/^[a-f0-9]{24}$/.test(id)||!['play','original','hls','hls-proxy','qualities'].includes(kind))return json(res,400,{error:'Vídeo inválido.'});
  const key=viewer.getVideoKey(id);
  if(!key)return json(res,404,{error:'Atualize o álbum para recuperar o vídeo.'});
  try{
    if(['hls','hls-proxy','qualities'].includes(kind))return await respondManifest(res,url,kind,()=>library.manifestForKey(key));
    const target=await library.linkForKey(key,kind==='original');
    res.writeHead(302,{Location:target});return res.end();
  }catch{return json(res,502,{error:'O Google não liberou esta versão do vídeo.'});}
}
// Check just the first video of the most recently registered album, without
// downloading the video or logging its URL, key or other account data.
async function probeVideo(url){
  for(let i=0;i<4;i++){
    if(!googleMediaUrl(url))return 'endereço indisponível';
    const response=await fetch(url,{headers:{Range:'bytes=0-1023'},redirect:'manual',signal:AbortSignal.timeout(12000)});
    const next=response.headers.get('location'),type=response.headers.get('content-type')||'';
    await response.body?.cancel();
    if([301,302,303,307,308].includes(response.status)&&next){url=new URL(next,url).href;continue;}
    return String(response.status)+'/'+(/^video\//i.test(type)?'vídeo':/^application\/octet-stream/i.test(type)?'binário':'outro');
  }
  return 'redirecionamento indisponível';
}
async function checkLatestAlbum(albums){
  if(!albums.length||!fs.existsSync(config))return;
  const row=await albumStore.getShare(albums[0].key);if(!row?.share_url)return;
  const data=await viewer.firstPage(albums[0].key,row.share_url);
  const item=data.items.find(i=>i.video);if(!item)return;
  const key=viewer.getVideoKey(item.id);
  const reason=e=>e?.name==='TimeoutError'?'tempo esgotado':e?.name==='TypeError'?'falha de conexão':/^Manifesto HTTP \d{3}$/.test(e?.message)?e.message:e?.message==='O Google não liberou o arquivo original.'?'sem link de vídeo':e?.message==='O Google recusou a consulta.'?'consulta recusada':'indisponível';
  const checks=await Promise.all([
    ...['=m22','=m18','=dv','=d'].map(s=>probeVideo(item.original.slice(0,-2)+s).catch(reason)),
    key?library.linkForKey(key,false).then(probeVideo).catch(reason):'sem chave',
    key?library.manifestForKey(key).then(m=>'disponível ('+m.split('\n').filter(x=>x.startsWith('#EXT-X-STREAM-INF')).length+' variantes)').catch(reason):'sem chave'
  ]);
  console.log('Diagnóstico de vídeo do álbum recente: 720p '+checks[0]+'; 360p '+checks[1]+'; padrão '+checks[2]+'; original '+checks[3]+'; autenticado '+checks[4]+'; HLS '+checks[5]+'; chave na primeira página '+Boolean(key&&library.knownKey(key))+'.');
}
function view(job){return {id:job.id,name:job.name,size:job.size,state:job.state,message:job.message,createdAt:job.createdAt,finishedAt:job.finishedAt||null,albumMode:job.album.mode,albumLabel:job.album.label,albumKey:job.albumKey||null};}
function runEngine(file,localConfig,album){
  return new Promise((resolve,reject)=>{
    const args=['--config',localConfig,'upload',file,'--threads','1','--no-tui','--log-level','error'];
    if(album.mode!=='normal')args.push('--album='+album.target);
    // Pass only the minimum environment; never expose the site's password to child processes.
    const child=spawn(bin,args,{env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:path.dirname(localConfig),LANG:'C.UTF-8'},stdio:['ignore','pipe','pipe'],shell:false});
    let out='',tooMuch=false,timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},90*60*1000);
    child.stdout.on('data',d=>{if(out.length+d.length>1024*1024){tooMuch=true;child.kill('SIGKILL');}else out+=d.toString();});
    // Never publish raw GoToHP output, which can include account information.
    child.stderr.resume();
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('close',code=>{
      clearTimeout(timer);
      if(timedOut)return reject(Error('Tempo máximo de envio excedido.'));
      if(tooMuch)return reject(Error('Resposta do GoToHP excedeu o limite.'));
      let result;
      try{result=JSON.parse(out.trim());}catch{return reject(Error('O GoToHP não confirmou o envio. Confira a configuração da conta.'));}
      if(!result||result.total!==1||(!result.succeeded&&!result.skipped))return reject(Error('O GoToHP não confirmou o envio. Confira sua conta e tente novamente.'));
      if(album.mode!=='normal'){
        const summary=result.album;
        const keys=Array.isArray(summary?.albumKeys)?summary.albumKeys.filter(k=>typeof k==='string'&&albumKeyPattern.test(k)):[];
        const key=album.mode==='existing'?keys.find(k=>k===album.target):keys[0];
        if(code===0&&!result.failed&&!summary?.error&&summary?.itemsAdded>=1&&key)return resolve({state:'done',albumKey:key,message:'Arquivo adicionado ao álbum.'});
        if(result.succeeded===1&&!result.failed)return resolve({state:'partial',message:'Arquivo enviado, mas a inclusão no álbum não foi confirmada. Confira no Google Fotos.'});
        if(result.skipped===1&&code===0&&!result.failed)return resolve({state:'skipped',message:'Arquivo ignorado; inclusão no álbum não confirmada.'});
      }
      if(code!==0||result.failed>0)return reject(Error('O GoToHP informou uma falha. Confira sua conta e tente novamente.'));
      if(result.succeeded===1)return resolve({state:'done',message:'Envio confirmado pelo GoToHP.'});
      if(result.skipped===1)return resolve({state:'skipped',message:'Arquivo ignorado pelo GoToHP (possivelmente já existente).'});
      reject(Error('Resultado inesperado do GoToHP.'));
    });
  });
}
async function processJob(job,dir,file){
  let result;
  try{
    // Copy the secret into a private writable directory so the CLI may migrate it.
    const localConfig=path.join(dir,'gotohp.config');
    await fsp.copyFile(config,localConfig);
    await fsp.chmod(localConfig,0o600);
    result=await runEngine(file,localConfig,job.album);
    if(result.albumKey&&albumStore.available()){
      try{await albumStore.save([{key:result.albumKey,label:job.album.label}],job.album.mode==='new');}
      catch{console.warn('Não foi possível registrar o álbum do envio no catálogo.');}
    }
  }catch(e){result={state:'error',message:e.message.startsWith('O GoToHP')||e.message.startsWith('Nenhum arquivo')||e.message.startsWith('Tempo máximo')?e.message:'Falha ao enviar. Verifique a configuração e tente novamente.'};}
  finally{await fsp.rm(dir,{recursive:true,force:true}).catch(()=>{});Object.assign(job,result);job.finishedAt=new Date().toISOString();busy=false;}
}
async function upload(req,res){
  if(!originHeader(req)||req.headers['x-upload-request']!=='1')return json(res,403,{error:'Solicitação de envio inválida.'});
  const ready=readiness();
  if(!ready.engine)return json(res,503,{error:'O executável do GoToHP não está instalado no servidor.'});
  if(!ready.account)return json(res,503,{error:'A configuração da conta GoToHP não foi encontrada. Confira o arquivo secreto gotohp.config no Render.'});
  if(busy)return json(res,409,{error:'Outro envio está em andamento. Aguarde.'});
  let name,album;
  try{name=safeName(req.headers['x-file-name']);album=parseAlbum(req.headers);}catch(e){return json(res,400,{error:e.message});}
  const length=Number(req.headers['content-length']);
  if(Number.isFinite(length)&&(length<=0||length>maxBytes))return json(res,413,{error:'Limite de 4 GB por arquivo.'});
  busy=true;
  let dir;
  try{
    // Check available temporary disk for large uploads before accepting their body.
    if(Number.isFinite(length)&&length>0){
      const disk=await fsp.statfs(os.tmpdir());
      if(disk.bavail*disk.bsize<length+reserveBytes){
        busy=false;
        return json(res,507,{error:'Espaço temporário insuficiente no servidor para este arquivo.'});
      }
    }
    dir=await fsp.mkdtemp(path.join(os.tmpdir(),'galeria-upload-'));
    // Keep file separate from the configuration, including filenames that may collide.
    const mediaDir=path.join(dir,'media');await fsp.mkdir(mediaDir,{mode:0o700});
    const file=path.join(mediaDir,name);
    let size=0;
    const limiter=new Transform({transform(chunk,enc,cb){size+=chunk.length;if(size>maxBytes)return cb(Error('Limite de 4 GB por arquivo.'));cb(null,chunk);}});
    await pipeline(req,limiter,fs.createWriteStream(file,{mode:0o600,flags:'wx'}));
    if(!size)throw Error('Arquivo vazio.');
    const job={id:crypto.randomUUID(),name,size,album,state:'sending',message:'Enviando ao Google Fotos...',createdAt:new Date().toISOString()};
    jobs.set(job.id,job);
    for(const [id,row] of jobs){if(jobs.size<=200)break;if(row.finishedAt)jobs.delete(id);}
    json(res,202,view(job));
    void processJob(job,dir,file);
  }catch(e){
    if(dir)await fsp.rm(dir,{recursive:true,force:true}).catch(()=>{});
    busy=false;
    if(!res.destroyed&&!res.headersSent)json(res,e.code==='ENOSPC'?507:400,{error:e.code==='ENOSPC'?'Espaço temporário insuficiente no servidor.':'Não foi possível receber o arquivo.'});
  }
}
const server=http.createServer(async(req,res)=>{
  security(res);
  const url=new URL(req.url,'http://localhost');
  if(req.method==='GET'&&url.pathname==='/healthz')return json(res,200,{ok:true});
  if(!authenticated(req,res))return;
  try{
    if(req.method==='GET'&&url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'index.html')));}
    if(req.method==='GET'&&url.pathname==='/assets/hls.min.js'){
      const file=require.resolve('hls.js/dist/hls.min.js');
      res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8'});
      return res.end(fs.readFileSync(file));
    }
    if(req.method==='GET'&&url.pathname==='/api/status')return json(res,200,readiness());
    if(['GET','POST'].includes(req.method)&&url.pathname==='/api/albums')return await catalogRequest(req,res);
    if(['GET','POST'].includes(req.method)&&url.pathname==='/api/album-view')return await albumViewRequest(req,res,url);
    if(req.method==='GET'&&url.pathname.startsWith('/api/video-stream/'))return await videoProxy.serve(req,res,url.pathname.split('/').at(-1).replace(/\.m3u8$/,''));
    if(req.method==='GET'&&url.pathname.startsWith('/api/album-video/'))return await albumVideo(req,res,url);
    if(req.method==='GET'&&url.pathname==='/api/storage')return storageRequest(req,res,url);
    if(req.method==='GET'&&url.pathname==='/api/library')return await libraryRequest(req,res,url);
    if(req.method==='GET'&&url.pathname.startsWith('/api/library/media/'))return await libraryMedia(req,res,url);
    if(req.method==='GET'&&url.pathname==='/api/jobs')return json(res,200,[...jobs.values()].map(view).reverse());
    if(req.method==='GET'&&url.pathname.startsWith('/api/jobs/')){const job=jobs.get(url.pathname.slice(10));return job?json(res,200,view(job)):json(res,404,{error:'Envio não encontrado (o servidor pode ter reiniciado).'});}
    if(req.method==='POST'&&url.pathname==='/api/upload')return await upload(req,res);
    json(res,404,{error:'Rota não encontrada.'});
  }catch{if(!res.headersSent&&!res.destroyed)json(res,500,{error:'Erro interno do servidor.'});}
});
server.requestTimeout=90*60*1000;
server.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>{
  console.log('Minha Galeria iniciada.');
  if(fs.existsSync(config)&&process.env.LIBRARY_SKIP_WARMUP!=='1'){
    libraryFirst().then(data=>{console.log('Biblioteca privada consultada: '+data.items.length+' itens na primeira página.');const video=data.items.find(item=>item.video);if(video)library.manifest(video.id).then(async m=>{console.log('Diagnóstico de streaming da biblioteca: manifesto disponível ('+(m.match(/#EXT-X-STREAM-INF:/g)||[]).length+' variantes).');console.log('Qualidades da amostra da biblioteca: '+(manifestQualities(m).map(q=>q+'p').join(', ')||'não informadas')+'.');console.log('Diagnóstico de segmentos: '+await videoProxy.probe(m).catch(()=> 'consulta indisponível')+'.');},()=>console.warn('Diagnóstico de streaming da biblioteca: manifesto indisponível para a amostra.'));if(process.env.STORAGE_SKIP_WARMUP!=='1'&&storageSummary.state==='idle')startStorageScan();},e=>console.warn('Consulta inicial da biblioteca privada indisponível. '+(['O Google recusou a consulta.','O Google não retornou uma biblioteca reconhecível.','A autenticação do Google Fotos não foi aceita. Verifique a conta no GoToHP.','A conta selecionada no GoToHP não tem uma configuração compatível.','Esta configuração exige autenticação vinculada ao dispositivo; a leitura da biblioteca ainda não é compatível.'].includes(e.message)?e.message:'Falha na comunicação com o Google.')));
  }
  if(albumStore.available())albumStore.list().then(albums=>{console.log('Catálogo permanente de álbuns conectado.');if(process.env.LIBRARY_SKIP_WARMUP!=='1')checkLatestAlbum(albums).catch(()=>console.warn('Diagnóstico de vídeo do álbum recente indisponível.'));},()=>console.warn('Catálogo permanente de álbuns indisponível.'));
});



