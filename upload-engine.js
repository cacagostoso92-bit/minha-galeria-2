const path=require('node:path');
const {spawn}=require('node:child_process');
const bin=process.env.GOTOHP_BIN||path.join(__dirname,'.bin','gotohp-cli');
const mediaExt=new Set(['.jpg','.jpeg','.png','.gif','.webp','.heic','.heif','.avif','.bmp','.tif','.tiff','.dng','.mp4','.mov','.m4v','.webm','.avi','.mkv','.mpg','.mpeg','.3gp','.mts','.m2ts']);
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

module.exports={bin,safeName,parseAlbum,runEngine};
