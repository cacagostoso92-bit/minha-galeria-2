const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const tag = 'v0.11.0';
const repo = 'https://github.com/xob0t/gotohp';
const expected = '945021d5dbc36a96f53121eb4f907ace39d9457cea1b43107ed1986441b29030';
const dir = path.join(__dirname, '.bin');
const bin = path.join(dir, 'gotohp-cli');
const cleanEnv={PATH:process.env.PATH,HOME:os.homedir(),LANG:'C.UTF-8'};
const run = (cmd,args,options={}) => spawnSync(cmd,args,{stdio:'inherit',timeout:180000,env:cleanEnv,...options});

async function setup(){
  if(process.env.GOTOHP_SKIP_INSTALL === '1') return;
  fs.mkdirSync(dir,{recursive:true});
  if(process.platform !== 'linux' || process.arch !== 'x64') throw Error('Use Linux amd64 ou defina GOTOHP_SKIP_INSTALL=1 e GOTOHP_BIN.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'gotohp-build-'));
  try {
    // Prefer compiling the upstream source at the pinned release.
    const hasGo = spawnSync('go',['version'],{stdio:'ignore'}).status === 0;
    if(hasGo && process.env.GOTOHP_PREBUILT !== '1'){
      console.log('Compilando o código original GoToHP '+tag);
      const src = path.join(tmp,'src');
      const cloned = run('git',['clone','--depth','1','--branch',tag,repo+'.git',src]);
      if(cloned.status === 0){
        const built = run('go',['build','-tags','cli','-trimpath','-buildvcs=false','-o',path.join(tmp,'gotohp-cli'),'.'],{cwd:src,env:{...cleanEnv,CGO_ENABLED:'0',GOTOOLCHAIN:'auto'}});
        if(built.status === 0){
          fs.copyFileSync(path.join(tmp,'gotohp-cli'),bin);
          fs.chmodSync(bin,0o755);
          if(run(bin,['version']).status===0) return;
        }
      }
      console.log('Compilação indisponível; usando a distribuição original verificada.');
    }
    const response = await fetch(repo+'/releases/download/'+tag+'/gotohp-cli_amd64',{signal:AbortSignal.timeout(120000)});
    if(!response.ok || !response.body) throw Error('Download GoToHP: HTTP '+response.status);
    const download=path.join(tmp,'gotohp-cli.download');
    await pipeline(Readable.fromWeb(response.body),fs.createWriteStream(download,{mode:0o700}));
    const hash=crypto.createHash('sha256').update(fs.readFileSync(download)).digest('hex');
    if(hash!==expected)throw Error('Checksum do GoToHP não corresponde à versão publicada.');
    fs.copyFileSync(download,bin);fs.chmodSync(bin,0o755);
    if(run(bin,['version']).status!==0) throw Error('GoToHP não executou neste ambiente.');
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}
setup().catch(e=>{console.error(e.message);process.exitCode=1;});

