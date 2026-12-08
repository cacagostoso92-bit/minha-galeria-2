// Read-only account library integration, based on xob0t/gpmc (MIT).
// No Google credentials or upstream pagination tokens are returned to the browser.
const fs=require('node:fs/promises');
const crypto=require('node:crypto');
const protocol=require('./library-protocol.json');
const LIB='https://photosdata-pa.googleapis.com/6439526531001121323/18047484249733410717';
const DOWNLOAD='https://photosdata-pa.googleapis.com/$rpc/social.frontend.photos.preparedownloaddata.v1.PhotosPrepareDownloadDataService/PhotosPrepareDownload';
const keyPattern=/^[A-Za-z0-9_-]{10,512}$/;
const videoExt=/\.(mp4|mov|m4v|webm|avi|mkv|mpg|mpeg|3gp|mts|m2ts)$/i;
const photoExt=/\.(jpg|jpeg|png|gif|webp|heic|heif|avif|bmp|tif|tiff|dng|raw)$/i;
const ua='com.google.android.apps.photos/49029607 (Linux; U; Android 9; en_US; Pixel XL; Build/PQ2A.190205.001; Cronet/127.0.6510.5) (gzip)';
function scalar(s){s=s.trim();if(s[0]==='"'&&s.endsWith('"'))return JSON.parse(s);if(s[0]==="'"&&s.endsWith("'"))return s.slice(1,-1).replace(/''/g,"'");return s;}
function selectedCredential(raw){
  let selected='',creds=[],reading=false;
  for(const line of raw.split(/\r?\n/)){
    let m=line.match(/^\s*selected\s*:\s*(.*?)\s*$/);if(m){selected=scalar(m[1]);reading=false;continue;}
    if(/^\s*credentials\s*:\s*$/.test(line)){reading=true;continue;}
    if(reading){m=line.match(/^\s*-\s+(.+)$/);if(m){creds.push(scalar(m[1]));continue;}if(line.trim()&&!line.trim().startsWith('#'))reading=false;}
  }
  const result=creds.map(s=>new URLSearchParams(s)).find(c=>selected&&c.get('Email')?.toLowerCase()===selected.toLowerCase());
  if(!result||!result.get('Token'))throw Error('A conta selecionada no GoToHP não tem uma configuração compatível.');
  if(result.has('token_binding_alias')||result.has('it_caveat_types'))throw Error('Esta configuração exige autenticação vinculada ao dispositivo; a leitura da biblioteca ainda não é compatível.');
  return result;
}
function vi(n){n=BigInt(n);if(n<0n)n=BigInt.asUintN(64,n);let a=[];while(n>=128n){a.push(Number(n&127n)|128);n>>=7n;}a.push(Number(n));return Buffer.from(a);}
function encode(obj){
  const parts=[];
  for(const [key,raw] of Object.entries(obj)){
    const field=Number(key.split('-')[0]);
    for(const v of Array.isArray(raw)?raw:[raw]){
      if(typeof v==='number'){parts.push(vi(field*8),vi(v));continue;}
      const bytes=typeof v==='string'?Buffer.from(v):Buffer.isBuffer(v)?v:encode(v);
      parts.push(vi(field*8+2),vi(bytes.length),bytes);
    }
  }
  return Buffer.concat(parts);
}
function wire(buf){
  if(!Buffer.isBuffer(buf))return new Map();
  let offset=0;const fields=new Map();
  function read(){let n=0n;for(let i=0;i<10;i++){if(offset>=buf.length)throw Error('Resposta incompleta');const b=buf[offset++];n|=BigInt(b&127)<<BigInt(7*i);if(!(b&128))return n;}throw Error('Resposta inválida');}
  while(offset<buf.length){
    const tag=Number(read()),id=Math.floor(tag/8),type=tag&7;let v;
    if(!id||!Number.isSafeInteger(tag))throw Error('Resposta inválida');
    if(type===0)v=read();
    else if(type===2||type===1||type===5){const len=type===2?Number(read()):type===1?8:4;if(!Number.isSafeInteger(len)||len<0||offset+len>buf.length)throw Error('Resposta incompleta');v=buf.subarray(offset,offset+len);offset+=len;}
    else throw Error('Formato de resposta não reconhecido');
    if(!fields.has(id))fields.set(id,[]);fields.get(id).push(v);
  }
  return fields;
}
const field=(map,id)=>map.get(id)?.[0];
const child=(map,id)=>wire(field(map,id));
const str=v=>Buffer.isBuffer(v)?v.toString('utf8'):'';
const num=v=>typeof v==='bigint'&&v<=BigInt(Number.MAX_SAFE_INTEGER)?Number(v):0;
const bytesNumber=v=>typeof v==='bigint'&&v>=0n&&v<=BigInt(Number.MAX_SAFE_INTEGER)?Number(v):null;
function parsePage(bytes,{includeArchived=false}={}){
  const envelope=wire(bytes),root=child(envelope,1);
  if(!envelope.has(1))throw Error('O Google não retornou uma biblioteca reconhecível.');
  const items=[];let unparsed=0;
  for(const b of root.get(2)||[]){
    try{
      const row=wire(b),key=str(field(row,1)),meta=child(row,2),kind=child(row,5);
      if(!keyPattern.test(key)){unparsed++;continue;}
      const archived=num(field(child(meta,29),1))===1;
      if(num(field(child(meta,16),3))||(!includeArchived&&archived)||num(field(child(meta,39),1))===1)continue;
      const title=str(field(meta,4)).slice(0,250),video=kind.has(3)||videoExt.test(title);
      if(!video&&!kind.has(2)&&!photoExt.test(title)){unparsed++;continue;}
      const id=crypto.createHash('sha256').update(key).digest('hex').slice(0,32);
      const size=bytesNumber(field(meta,10)),quota=child(meta,35);
      // The protobuf quota submessage omits default-zero charged bytes.
      // If the entire submessage is absent its charge is unknown, not zero.
      const charged=quota.has(2)?bytesNumber(field(quota,2)):(quota.size?0:null);
      items.push({id,key,title:title|| (video?'Vídeo':'Foto'),video,timestamp:num(field(meta,7)),sizeBytes:size>0?size:null,chargedBytes:charged,archived});
    }catch{unparsed++;/* Never log media data or credentials. */}
  }
  const cursor=str(field(root,1));
  if(cursor.length>65536)throw Error('Página inválida.');
  return {items,cursor,unparsed};
}
function googleMediaUrl(value){
  try{const u=new URL(value);if(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&(/^[a-z0-9.-]+\.googleusercontent\.com$/.test(u.hostname)||/^[a-z0-9.-]+\.googlevideo\.com$/.test(u.hostname)))return u.href;}catch{}
  return '';
}
function validateManifest(raw,base){
  if(!raw.startsWith('#EXTM3U'))throw Error('O Google ainda não disponibilizou o manifesto HLS.');
  let count=0;
  function safe(value){
    const uri=googleMediaUrl(new URL(value,base).href);
    if(!uri)throw Error('Endereço de vídeo inválido.');
    count++;return uri;
  }
  const manifest=raw.split(/\r?\n/).map(line=>{
    if(!line.trim())return line;
    if(!line.startsWith('#'))return safe(line.trim());
    return line.replace(/URI="([^"]+)"/g,(_,url)=>'URI="'+safe(url)+'"');
  }).join('\n');
  if(!count)throw Error('O Google ainda não disponibilizou segmentos de vídeo.');
  return manifest;
}
// A resolution is the shorter image dimension, so portrait 1080x1920
// and landscape 1920x1080 can both be selected as 1080p.
function variantResolution(line){
  if(!line.startsWith('#EXT-X-STREAM-INF:'))return null;
  const m=line.match(/(?:^|[:,])RESOLUTION=(\d{1,5})x(\d{1,5})(?:,|$)/i);
  const w=Number(m?.[1]),h=Number(m?.[2]);
  return w>0&&h>0?Math.min(w,h):null;
}
function manifestQualities(raw){
  return [...new Set(raw.split(/\r?\n/).map(variantResolution).filter(Boolean))].sort((a,b)=>b-a);
}
function selectManifestQuality(raw,quality){
  if(!quality)return raw;
  const lines=raw.split(/\r?\n/),result=[];let matched=0;
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(line.startsWith('#EXT-X-STREAM-INF:')){
      let j=i+1;
      while(j<lines.length&&!lines[j].trim())j++;
      if(j>=lines.length||lines[j].startsWith('#'))throw Error('Manifesto inválido.');
      if(variantResolution(line)===quality){result.push(...lines.slice(i,j+1));matched++;}
      i=j;
    }else if(!line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')&&!line.startsWith('#EXT-X-IMAGE-STREAM-INF:'))result.push(line);
  }
  if(!matched)throw Error('Qualidade indisponível.');
  return result.join('\n');
}
function parseDownload(bytes){
  const m=child(child(child(wire(bytes),1),5),2);
  const edited=googleMediaUrl(str(field(m,5))),original=googleMediaUrl(str(field(m,6)));
  if(!edited&&!original)throw Error('O Google não liberou o arquivo original.');
  return {edited:edited||original,original:original||edited};
}
async function bounded(r,max){
  if(!r.ok||!r.body)throw Error('O Google recusou a consulta.');
  let size=0;const pieces=[];for await(const c of r.body){size+=c.length;if(size>max)throw Error('Resposta muito grande.');pieces.push(Buffer.from(c));}
  return Buffer.concat(pieces);
}
function createReader(config,{fetcher=fetch,clock=Date.now,readConfig=fs.readFile}={}){
  let token='',expiry=0,tokenPromise=null;
  const cursors=new Map(),media=new Map(),links=new Map(),manifests=new Map(),manifestRequests=new Map();
  async function authenticate(){
    if(token&&expiry>clock()+30000)return token;
    if(tokenPromise)return tokenPromise;
    tokenPromise=(async()=>{
      let credential;try{credential=selectedCredential(await readConfig(config,'utf8'));}catch(e){throw Error(e.code?'Não foi possível ler a configuração GoToHP.':e.message);}
      const params=new URLSearchParams();
      for(const k of ['androidId','client_sig','callerSig','device_country','Email','google_play_services_version','lang','oauth2_foreground','sdk_version','service','Token']){const v=credential.get(k);if(v!==null)params.set(k,v);}
      params.set('app','com.google.android.apps.photos');params.set('callerPkg','com.google.android.apps.photos');
      const r=await fetcher('https://android.googleapis.com/auth',{method:'POST',body:params,headers:{'Content-Type':'application/x-www-form-urlencoded','User-Agent':'GoogleAuth/1.4 (Pixel XL PQ2A.190205.001); gzip',app:'com.google.android.apps.photos',device:params.get('androidId')||''},redirect:'error',signal:AbortSignal.timeout(20000)});
      const output=(await bounded(r,65536)).toString('utf8');
      const values=new Map(output.split(/\r?\n/).filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]));
      const value=values.get('Auth'),exp=Number(values.get('Expiry'))*1000;
      if(!value||!(exp>clock())||/[\r\n]/.test(value))throw Error('A autenticação do Google Fotos não foi aceita. Verifique a conta no GoToHP.');
      token=value;expiry=exp;return token;
    })().finally(()=>{tokenPromise=null;});
    return tokenPromise;
  }
  async function request(url,opts={},authorized=true){
    const get=async()=>fetcher(url,{...opts,headers:{'User-Agent':ua,...opts.headers,...(authorized?{Authorization:'Bearer '+await authenticate()}:{})},redirect:'manual',signal:AbortSignal.timeout(35000)});
    let r=await get();if(authorized&&r.status===401){await r.body?.cancel();expiry=0;token='';r=await get();}
    return r;
  }
  async function rpc(url,body){
    return bounded(await request(url,{method:'POST',body:encode(body),headers:{'Content-Type':'application/x-protobuf','Accept-Language':'en-US','x-goog-ext-173412678-bin':'CgcIAhClARgC','x-goog-ext-174067345-bin':'CgIIAg=='}}),16*1024*1024);
  }
  function saveCursor(state){
    while(cursors.size>=80)cursors.delete(cursors.keys().next().value);
    const id=crypto.randomUUID();cursors.set(id,{...state,expiry:clock()+30*60*1000});return id;
  }
  function publicItem(m){
    while(media.size>=25000)media.delete(media.keys().next().value);
    media.set(m.id,{...m,expiry:clock()+2*60*60*1000});
    const url='/api/library/media/'+m.id;
    return {id:m.id,title:m.title,timestamp:m.timestamp,video:m.video,private:true,thumb:url+'?kind=thumb',src:url+'?kind='+(m.video?'play':'photo'),original:url+'?kind=original'};
  }
  async function page(id){
    let state;
    if(id){state=cursors.get(id);if(!state||state.expiry<clock())throw Error('A lista expirou. Clique em Atualizar.');}
    else state={pending:[],cursor:null,initial:true};
    let pending=state.pending,cursor=state.cursor,initial=state.initial;
    for(let attempts=0;attempts<3&&pending.length<60&&(initial||cursor);attempts++){
      const body=structuredClone(initial?protocol.first:protocol.next);
      if(!initial)body['1']['4']=cursor;
      const before=cursor,result=parsePage(await rpc(LIB,body));initial=false;cursor=result.cursor;
      if(cursor===before)cursor='';
      pending=pending.concat(result.items);
    }
    const items=pending.slice(0,60).map(publicItem),rest=pending.slice(60);
    return {items,next:rest.length||cursor?saveCursor({pending:rest,cursor,initial:false}):null};
  }
  async function scanStorage(onProgress=()=>{},limits={}){
    const started=clock(),maxPages=limits.maxPages??5000,maxItems=limits.maxItems??250000,maxMillis=limits.maxMillis??10*60*1000;
    let cursor=null,initial=true,totalBytes=0,chargedBytes=0,items=0,photos=0,videos=0,sizeKnown=0,chargedKnown=0,unparsed=0,pages=0;
    const seen=new Set(),seenCursors=new Set();
    function report(state,reason=''){
      const result={state,reason,totalBytes,chargedBytes,items,photos,videos,sizeKnown,chargedKnown,unparsed,pages,updatedAt:clock()};
      onProgress(result);return result;
    }
    report('running');
    try{
      while(initial||cursor){
        if(pages>=maxPages||clock()-started>=maxMillis)return report('partial','A consulta atingiu o limite de segurança. Os valores abaixo são parciais.');
        const body=structuredClone(initial?protocol.first:protocol.next);
        if(!initial)body['1']['4']=cursor;
        const result=parsePage(await rpc(LIB,body),{includeArchived:true});
        initial=false;pages++;unparsed+=result.unparsed;
        for(const m of result.items){
          if(seen.has(m.id))continue;
          if(items>=maxItems)return report('partial','A consulta atingiu o limite de arquivos. Os valores abaixo são parciais.');
          seen.add(m.id);items++;if(m.video)videos++;else photos++;
          if(m.sizeBytes!==null){if(!Number.isSafeInteger(totalBytes+m.sizeBytes))return report('partial','Total acima do limite de cálculo.');totalBytes+=m.sizeBytes;sizeKnown++;}
          if(m.chargedBytes!==null){if(!Number.isSafeInteger(chargedBytes+m.chargedBytes))return report('partial','Total acima do limite de cálculo.');chargedBytes+=m.chargedBytes;chargedKnown++;}
        }
        cursor=result.cursor;report('running');
        if(cursor){const digest=crypto.createHash('sha256').update(cursor).digest('hex');if(seenCursors.has(digest))return report('partial','O Google repetiu uma página da biblioteca. Tente atualizar.');seenCursors.add(digest);}
      }
      return report('complete');
    }catch{return report(pages?'partial':'error',pages?'A consulta foi interrompida. Os dados exibidos são parciais.':'Não foi possível consultar o armazenamento. Confira a conta e tente atualizar.');}
  }
  function getItem(id){const m=media.get(id);if(!m||m.expiry<clock())throw Error('Item expirado. Atualize a biblioteca.');return m;}
  async function image(id,large){
    const m=getItem(id),size=large?1800:420;
    let url='https://ap2.googleusercontent.com/gpa/'+m.key+'=k-sg-w'+size+'-h'+size+'-rj-no'+(large?'':'-c');
    let r=await request(url);
    if([301,302,303,307,308].includes(r.status)){
      const target=googleMediaUrl(r.headers.get('location')||'');await r.body?.cancel();if(!target)throw Error('Imagem indisponível.');
      r=await request(target,{},false);
    }
    const type=r.headers.get('content-type')||'';
    if(!/^image\/(jpeg|png|webp|gif|avif)(?:;|$)/i.test(type))throw Error('Imagem indisponível.');
    return {bytes:await bounded(r,6*1024*1024),type};
  }
  async function link(id,original){
    return linkForKey(getItem(id).key,original);
  }
  async function linkForKey(key,original){
    if(typeof key!=='string'||!keyPattern.test(key))throw Error('Mídia inválida.');
    const id=crypto.createHash('sha256').update(key).digest('hex');let result=links.get(id);
    if(!result||result.expiry<clock()){
      const body=structuredClone(protocol.download);body['1']['1']['1']=key;
      result={...parseDownload(await rpc(DOWNLOAD,body)),expiry:clock()+2*60*1000};
      while(links.size>=100)links.delete(links.keys().next().value);links.set(id,result);
    }
    return original?result.original:result.edited;
  }
  async function manifest(id){
    const m=getItem(id);if(!m.video)throw Error('Mídia não é vídeo.');
    return manifestForKey(m.key);
  }
  async function manifestForKey(key){
    if(typeof key!=='string'||!keyPattern.test(key))throw Error('Mídia inválida.');
    const id=crypto.createHash('sha256').update(key).digest('hex'),cached=manifests.get(id);
    if(cached&&cached.expiry>clock())return cached.value;
    if(manifestRequests.has(id))return manifestRequests.get(id);
    const pending=(async()=>{
    const base='https://lh3.googleusercontent.com/p/'+key+'%3Dmm%2Chls-vm';
    let response=await request(base,{method:'POST'});
    for(let i=0;i<3&&[301,302,303,307,308].includes(response.status);i++){
      const target=googleMediaUrl(new URL(response.headers.get('location')||'',base).href);await response.body?.cancel();
      if(!target)throw Error('Manifesto indisponível.');
      response=await request(target,{},false);
    }
    if(!response.ok){await response.body?.cancel();throw Error('Manifesto HTTP '+response.status);}
    const manifest=(await bounded(response,2*1024*1024)).toString('utf8');
    const value=validateManifest(manifest,response.url||base);
    // Masters are usually only a few KB. Limit both size and cache count.
    if(value.length<=128*1024){
      while(manifests.size>=24)manifests.delete(manifests.keys().next().value);
      manifests.set(id,{value,expiry:clock()+45*1000});
    }
    return value;
    })().finally(()=>manifestRequests.delete(id));
    manifestRequests.set(id,pending);
    return pending;
  }
  const knownKey=key=>typeof key==='string'&&media.has(crypto.createHash('sha256').update(key).digest('hex').slice(0,32));
  return {page,image,link,linkForKey,manifest,manifestForKey,knownKey,scanStorage};
}
module.exports={createReader,selectedCredential,parsePage,parseDownload,encode,wire,googleMediaUrl,validateManifest,manifestQualities,selectManifestQuality};

