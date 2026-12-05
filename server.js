const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const password=process.env.APP_PASSWORD;
const bin=process.env.GOTOHP_BIN || path.join(__dirname,'.bin','gotohp-cli');
const config=process.env.GOTOHP_CONFIG_PATH || '/etc/secrets/gotohp.config';
const maxBytes=4*1024*1024*1024;
const reserveBytes=128*1024*1024;
const jobs=new Map();
let busy=false;
const mediaExt=new Set(['.jpg','.jpeg','.png','.gif','.webp','.heic','.heif','.avif','.bmp','.tif','.tiff','.dng','.mp4','.mov','.m4v','.webm','.avi','.mkv','.mpg','.mpeg','.3gp','.mts','.m2ts']);
const originHeader=req=>!req.headers.origin || (process.env.RENDER_EXTERNAL_URL ? req.headers.origin===process.env.RENDER_EXTERNAL_URL : ['http://'+req.headers.host,'https://'+req.headers.host].includes(req.headers.origin));
function json(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));}
function security(res){res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");}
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
function view(job){return {id:job.id,name:job.name,size:job.size,state:job.state,message:job.message,createdAt:job.createdAt,finishedAt:job.finishedAt||null};}
function runEngine(file,localConfig){
  return new Promise((resolve,reject)=>{
    const args=['--config',localConfig,'upload',file,'--threads','1','--no-tui','--log-level','error'];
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
      if(code!==0||result.failed>0)return reject(Error('O GoToHP informou uma falha. Confira sua conta e tente novamente.'));
      if(result.total!==1||(!result.succeeded&&!result.skipped))return reject(Error('Nenhum arquivo foi confirmado pelo GoToHP.'));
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
    result=await runEngine(file,localConfig);
  }catch(e){result={state:'error',message:e.message.startsWith('O GoToHP')||e.message.startsWith('Nenhum arquivo')||e.message.startsWith('Tempo máximo')?e.message:'Falha ao enviar. Verifique a configuração e tente novamente.'};}
  finally{await fsp.rm(dir,{recursive:true,force:true}).catch(()=>{});Object.assign(job,result);job.finishedAt=new Date().toISOString();busy=false;}
}
async function upload(req,res){
  if(!originHeader(req)||req.headers['x-upload-request']!=='1')return json(res,403,{error:'Solicitação de envio inválida.'});
  if(!readiness().engine||!readiness().account)return json(res,503,{error:'GoToHP ainda não configurado no servidor.'});
  if(busy)return json(res,409,{error:'Outro envio está em andamento. Aguarde.'});
  let name;
  try{name=safeName(req.headers['x-file-name']);}catch(e){return json(res,400,{error:e.message});}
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
    const job={id:crypto.randomUUID(),name,size,state:'sending',message:'Enviando ao Google Fotos...',createdAt:new Date().toISOString()};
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
    if(req.method==='GET'&&url.pathname==='/api/status')return json(res,200,readiness());
    if(req.method==='GET'&&url.pathname==='/api/jobs')return json(res,200,[...jobs.values()].map(view).reverse());
    if(req.method==='GET'&&url.pathname.startsWith('/api/jobs/')){const job=jobs.get(url.pathname.slice(10));return job?json(res,200,view(job)):json(res,404,{error:'Envio não encontrado (o servidor pode ter reiniciado).'});}
    if(req.method==='POST'&&url.pathname==='/api/upload')return await upload(req,res);
    json(res,404,{error:'Rota não encontrada.'});
  }catch{if(!res.headersSent&&!res.destroyed)json(res,500,{error:'Erro interno do servidor.'});}
});
server.requestTimeout=90*60*1000;
server.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>console.log('Minha Galeria iniciada.'));
