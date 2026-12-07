const http=require('node:http');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {bin,safeName,parseAlbum,runEngine}=require('./upload-engine');
const {verify}=require('./bridge-auth');

const origin=process.env.GALLERY_ORIGIN||'https://minha-galeria-node.onrender.com';
const secret=process.env.UPLOAD_BRIDGE_SECRET;
const configPath=process.env.GOTOHP_CONFIG_PATH;
const configText=process.env.GOTOHP_CONFIG;
const configured=()=>!!((configText&&configText.trim())||(configPath&&fs.existsSync(configPath)));
const CHUNK=8*1024*1024;
const MAX=Math.min(4*1024*1024*1024,Math.max(CHUNK,Number(process.env.MAX_UPLOAD_BYTES)||1024*1024*1024));
const reserve=128*1024*1024;
const jobs=new Map();
let active=null;
const status=()=>({engine:fs.existsSync(bin),account:configured(),authorized:typeof secret==='string'&&secret.length>=32,busy:!!active,maxBytes:MAX,chunkBytes:CHUNK});
function json(res,code,value){if(!res.headersSent&&!res.destroyed){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));}}
function publicJob(job){return {id:job.id,name:job.name,size:job.size,received:job.received,state:job.state,message:job.message,createdAt:job.createdAt,finishedAt:job.finishedAt||null,albumMode:job.album.mode,albumLabel:job.album.label,albumKey:job.albumKey||null};}
async function bodyJSON(req){
  const parts=[];let size=0;
  for await(const c of req){size+=c.length;if(size>8192)throw Error('Solicitação muito grande.');parts.push(c);}
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
async function release(job,result){
  await fsp.rm(job.dir,{recursive:true,force:true}).catch(()=>{});
  Object.assign(job,result);job.finishedAt=new Date().toISOString();job.writing=false;
  if(active===job)active=null;
  for(const [id,item] of jobs){if(jobs.size<=200)break;if(item.finishedAt)jobs.delete(id);}
}
async function start(req,res){
  const r=status();
  if(!r.engine||!r.account)return json(res,503,{error:'Configure a conta do GoToHP no servidor de upload.'});
  if(active)return json(res,409,{error:'Outro arquivo está em andamento.'});
  let data,name,album;
  try{
    data=await bodyJSON(req);
    name=safeName(encodeURIComponent(String(data.name||'')));
    album=parseAlbum({'x-album-mode':data.mode||'normal','x-album-target':encodeURIComponent(data.target||''),'x-album-label':encodeURIComponent(data.label||'')});
    if(!Number.isSafeInteger(data.size)||data.size<=0||data.size>MAX)return json(res,413,{error:'Arquivo acima do limite ou vazio.'});
  }catch(e){return json(res,400,{error:e.message||'Arquivo inválido.'});}
  if(active)return json(res,409,{error:'Outro arquivo está em andamento.'});
  const job={id:crypto.randomUUID(),name,size:data.size,received:0,album,state:'uploading',message:'Recebendo arquivo em partes...',createdAt:new Date().toISOString(),last:Date.now(),writing:true};
  active=job;
  try{
    const disk=await fsp.statfs(os.tmpdir());
    if(disk.bavail*disk.bsize<job.size+reserve){active=null;return json(res,507,{error:'Espaço temporário insuficiente para o arquivo.'});}
    job.dir=await fsp.mkdtemp(path.join(os.tmpdir(),'galeria-upload-'));
    const mediaDir=path.join(job.dir,'media');await fsp.mkdir(mediaDir,{mode:0o700});
    job.file=path.join(mediaDir,name);await fsp.writeFile(job.file,'',{mode:0o600,flag:'wx'});
    job.writing=false;jobs.set(job.id,job);
    return json(res,201,publicJob(job));
  }catch{if(job.dir)await fsp.rm(job.dir,{recursive:true,force:true}).catch(()=>{});active=null;return json(res,507,{error:'Não foi possível reservar espaço temporário.'});}
}
async function chunk(req,res,job){
  if(active!==job||job.state!=='uploading')return json(res,409,{error:'Envio não está recebendo partes.'});
  if(job.writing)return json(res,409,{error:'Já há uma parte em andamento.',received:job.received});
  const offset=Number(req.headers['x-upload-offset']);
  if(!Number.isSafeInteger(offset)||offset!==job.received)return json(res,409,{error:'Posição diferente da esperada.',received:job.received});
  const expected=Math.min(CHUNK,job.size-offset),length=Number(req.headers['content-length']);
  if(expected<=0||(Number.isFinite(length)&&length!==expected))return json(res,400,{error:'Tamanho da parte inválido.',received:job.received});
  job.writing=true;job.last=Date.now();
  let bytes=0;
  try{
    await pipeline(req,new Transform({transform(c,e,cb){bytes+=c.length;if(bytes>expected)return cb(Error('Parte acima do limite.'));cb(null,c);}}),fs.createWriteStream(job.file,{flags:'r+',start:offset}));
    if(bytes!==expected)throw Error('Parte incompleta.');
    job.received+=bytes;job.last=Date.now();return json(res,200,{received:job.received});
  }catch{await fsp.truncate(job.file,offset).catch(()=>{});return json(res,400,{error:'Parte incompleta. Tente novamente.',received:job.received});}
  finally{job.writing=false;}
}
async function processJob(job){
  let result;
  try{
    const config=path.join(job.dir,'gotohp.config');
    if(configText&&configText.trim())await fsp.writeFile(config,configText,{mode:0o600,flag:'wx'});
    else{await fsp.copyFile(configPath,config);await fsp.chmod(config,0o600);}
    result=await runEngine(job.file,config,job.album);
  }catch(e){result={state:'error',message:/^(O GoToHP|Tempo máximo)/.test(e.message)?e.message:'Falha no upload. Confira a configuração da conta.'};}
  await release(job,result);
}
const server=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Vary','Origin');
  const url=new URL(req.url,'http://localhost');
  if(req.headers.origin&&req.headers.origin!==origin)return json(res,403,{error:'Origem não autorizada.'});
  if(req.headers.origin===origin){
    res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Methods','GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type, X-Upload-Offset');
    res.setHeader('Access-Control-Max-Age','600');
  }
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
  if(req.method==='GET'&&['/','/healthz'].includes(url.pathname))return json(res,200,{ok:true,service:'gallery-uploader',version:1,ready:status().engine&&status().account&&status().authorized});
  if(!verify(secret,req.headers.authorization))return json(res,401,{error:'Autorização inválida ou expirada.'});
  try{
    if(req.method==='GET'&&url.pathname==='/api/status')return json(res,200,status());
    if(req.method==='GET'&&url.pathname==='/api/jobs')return json(res,200,[...jobs.values()].map(publicJob).reverse());
    if(req.method==='POST'&&url.pathname==='/api/upload/start')return await start(req,res);
    const match=/^\/api\/(jobs|upload)\/([a-f0-9-]{36})(?:\/(chunk|finish))?$/.exec(url.pathname);
    if(!match)return json(res,404,{error:'Rota não encontrada.'});
    const job=jobs.get(match[2]);if(!job)return json(res,404,{error:'Envio não encontrado.'});
    if(req.method==='GET'&&match[1]==='jobs'&&!match[3])return json(res,200,publicJob(job));
    if(req.method==='PUT'&&match[1]==='upload'&&match[3]==='chunk')return await chunk(req,res,job);
    if(req.method==='POST'&&match[1]==='upload'&&match[3]==='finish'){
      if(job.state!=='uploading')return json(res,202,publicJob(job));
      if(active!==job||job.writing||job.received!==job.size)return json(res,409,{error:'O arquivo não está completo.',received:job.received});
      job.state='sending';job.message='Enviando ao Google Fotos...';json(res,202,publicJob(job));void processJob(job);return;
    }
    if(req.method==='DELETE'&&match[1]==='upload'&&!match[3]){
      if(active!==job||job.state!=='uploading'||job.writing)return json(res,409,{error:'Não é possível cancelar este envio agora.'});
      job.writing=true;await release(job,{state:'error',message:'Envio cancelado.'});return json(res,200,publicJob(job));
    }
    return json(res,404,{error:'Rota não encontrada.'});
  }catch{return json(res,500,{error:'Falha interna do servidor de upload.'});}
});
setInterval(()=>{if(active?.state==='uploading'&&!active.writing&&Date.now()-active.last>20*60*1000){active.writing=true;void release(active,{state:'error',message:'Envio expirado.'});}},60000).unref();
server.requestTimeout=5*60*1000;
server.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>console.log('Servidor de upload iniciado.'));
