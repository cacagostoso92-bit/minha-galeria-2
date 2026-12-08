// Same-origin HLS fallback. Only URLs discovered in authenticated Google manifests
// are eligible; no caller-supplied remote URL or account credential is forwarded.
const crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const {googleMediaUrl,validateManifest}=require('./library-reader');
const playlistTags=/^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|RENDITION-REPORT):/;
const isMaster=raw=>/^#EXT-X-STREAM-INF:/m.test(raw)||/^#EXT-X-I-FRAME-STREAM-INF:/m.test(raw);
const redirect=new Set([301,302,303,307,308]);

function createVideoProxy({fetcher=fetch,clock=Date.now,maxEntries=15000,maxChars=12*1024*1024}={}){
  const links=new Map();let chars=0,active=0;
  function remove(id){const old=links.get(id);if(old){chars-=old.url.length;links.delete(id);}}
  function register(uri,kind){
    const url=googleMediaUrl(uri);
    if(!url||url.length>16384)throw Error('Endereço HLS inválido.');
    const id=crypto.createHash('sha256').update(kind+'\0'+url).digest('hex').slice(0,32);
    remove(id);
    while(links.size&&(links.size>=maxEntries||chars+url.length>maxChars))remove(links.keys().next().value);
    if(url.length>maxChars||maxEntries<1)throw Error('Limite de streaming.');
    links.set(id,{url,kind,expiry:clock()+6*60*60*1000});chars+=url.length;
    return '/api/video-stream/'+id+(kind==='playlist'?'.m3u8':'');
  }
  function rewrite(raw,base){
    const verified=validateManifest(raw,base),master=isMaster(verified);
    return verified.split('\n').map(line=>{
      if(!line.trim())return line;
      if(!line.startsWith('#'))return register(line.trim(),master?'playlist':'data');
      return line.replace(/URI="([^"]+)"/g,(_,uri)=>'URI="'+register(uri,playlistTags.test(line)?'playlist':'data')+'"');
    }).join('\n');
  }
  async function open(uri,{range,signal}={}){
    let url=googleMediaUrl(uri);
    for(let i=0;i<5&&url;i++){
      const r=await fetcher(url,{method:'GET',headers:{'Accept-Encoding':'identity',...(range?{Range:range}:{})},redirect:'manual',signal});
      if(!redirect.has(r.status))return {r,url};
      const to=r.headers.get('location');await r.body?.cancel();
      url=to?googleMediaUrl(new URL(to,url).href):'';
    }
    throw Error('Redirecionamento de vídeo inválido.');
  }
  async function readPlaylist(r,base){
    if(!r.ok||!r.body){await r.body?.cancel();throw Error('Playlist HTTP '+r.status);}
    let n=0;const parts=[];
    for await(const chunk of r.body){n+=chunk.length;if(n>2*1024*1024)throw Error('Playlist muito grande.');parts.push(Buffer.from(chunk));}
    return validateManifest(Buffer.concat(parts).toString('utf8'),base);
  }
  function error(res,status,message){
    if(!res.headersSent&&!res.destroyed){res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end(message);}
    else if(!res.destroyed)res.destroy();
  }
  async function serve(req,res,id){
    if(!/^[a-f0-9]{32}$/.test(id))return error(res,400,'Streaming inválido.');
    const entry=links.get(id);
    if(!entry||entry.expiry<clock()){remove(id);return error(res,404,'Abra o vídeo novamente.');}
    if(active>=12)return error(res,503,'Streaming ocupado. Tente novamente.');
    const range=req.headers.range;
    if(range&&(!/^bytes=(?:\d+-\d*|-\d+)$/.test(range)||range.length>80))return error(res,416,'Intervalo inválido.');
    active++;
    const ctrl=new AbortController();
    const finish=()=>ctrl.abort();
    res.once('close',finish);
    const timer=setTimeout(finish,90000);
    try{
      const {r,url}=await open(entry.url,{range:entry.kind==='data'?range:undefined,signal:ctrl.signal});
      if(entry.kind==='playlist'){
        const manifest=await readPlaylist(r,url),body=rewrite(manifest,url);
        if(res.destroyed)return;
        res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Cache-Control':'no-store'});res.end(body);return;
      }
      if(![200,206,416].includes(r.status)){await r.body?.cancel();return error(res,502,'Segmento indisponível.');}
      if(r.status===416){await r.body?.cancel();res.writeHead(416,{'Content-Range':r.headers.get('content-range')||'bytes */*'});res.end();return;}
      const type=r.headers.get('content-type')||'';
      if(!r.body||!(/^(?:video|audio)\//i.test(type)||/^(?:application\/(?:octet-stream|mp4)|binary\/octet-stream)(?:;|$)/i.test(type)||!type)){
        await r.body?.cancel();return error(res,502,'Formato de segmento indisponível.');
      }
      if(res.destroyed){await r.body?.cancel();return;}
      const headers={'Content-Type':type||'application/octet-stream','Cache-Control':'no-store'};
      for(const name of ['content-range','accept-ranges']){const value=r.headers.get(name);if(value)headers[name]=value;}
      if(!r.headers.get('content-encoding')||r.headers.get('content-encoding')==='identity'){
        const length=r.headers.get('content-length');if(length&&/^\d+$/.test(length))headers['Content-Length']=length;
      }
      res.writeHead(r.status,headers);
      await pipeline(r.body,res,{signal:ctrl.signal});
    }catch(e){if(!ctrl.signal.aborted)error(res,502,'Não foi possível carregar o segmento.');else if(!res.destroyed)res.destroy();}
    finally{clearTimeout(timer);res.removeListener('close',finish);active--;}
  }
  // A small real diagnostic: master -> one video playlist -> one byte range.
  // No signed URL, title, media key, or response body is written to logs.
  async function probe(master){
    const signal=AbortSignal.timeout(25000);
    let lines=master.split('\n'),variant='',playlist=master;
    if(isMaster(master)){
      const i=lines.findIndex(line=>line.startsWith('#EXT-X-STREAM-INF:'));
      variant=i>=0?lines.slice(i+1).find(line=>line.trim()&&!line.startsWith('#')):'';
      if(!variant)throw Error('Variante indisponível.');
      const {r,url}=await open(variant,{signal});
      const status=r.status,cors=r.headers.get('access-control-allow-origin')==='*';
      if(!r.ok){await r.body?.cancel();return 'playlist HTTP '+status;}
      playlist=await readPlaylist(r,url);
      lines=playlist.split('\n');
      const segment=lines.find(line=>line.trim()&&!line.startsWith('#'));
      if(!segment)return 'playlist HTTP '+status+'; sem segmento';
      const part=await open(segment,{signal,range:'bytes=0-1023'});
      const code=part.r.status,segmentCors=part.r.headers.get('access-control-allow-origin')==='*';
      const type=part.r.headers.get('content-type')||'';
      await part.r.body?.cancel();
      return 'playlist HTTP '+status+'; segmento HTTP '+code+'; CORS '+(cors&&segmentCors?'aberto':'restrito')+'; mídia '+(/^(?:video|audio)\//i.test(type)||/octet-stream|application\/mp4/i.test(type)?'sim':'não');
    }
    const segment=lines.find(line=>line.trim()&&!line.startsWith('#'));
    if(!segment)throw Error('Segmento indisponível.');
    const part=await open(segment,{signal,range:'bytes=0-1023'});const code=part.r.status;await part.r.body?.cancel();return 'segmento HTTP '+code;
  }
  return {rewrite,serve,probe};
}
module.exports={createVideoProxy};
