'use strict';
// No third-party packages. Only public frontend assets from a pinned commit.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const commit = '601cd98d92c86c449a9a7e5b9d2f3f18c95c6dd1';
const assets = {'index.html':'35dd42b12289c818e74e415e64565f6a61264404','app.css':'78c44ceb61b1ca0a5520495e7192b1e40ecd9482','app.js':'a14f5402a0861a099fd7150f2727dfc1d880966a'};
function blobSha(bytes) { return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'); }
async function obtain(name, local) {
  if (local) return fs.readFileSync(path.join(local,name));
  const url=`https://raw.githubusercontent.com/drom31-id2/PhotoFrame/${commit}/native-ui/${name}`;
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error(`${name}: HTTP ${response.status}`);
  const bytes=Buffer.from(await response.arrayBuffer());
  if(bytes.length>2_000_000)throw Error(`${name}: unexpected size`);
  return bytes;
}
async function main(){
 const arg=process.argv.slice(2);
 if(arg.length!==0&&(arg.length!==2||arg[0]!=='--from-dir'))throw Error('Usage: node tools/prepare-native-ui.cjs [--from-dir PATH_TO_NATIVE_UI]');
 const local=arg.length?path.resolve(arg[1]):null;
 const destination=path.join(root,'apps','desktop');
 const stage=fs.mkdtempSync(path.join(root,'.native-ui-stage-'));
 try {
   for(const [name,expected] of Object.entries(assets)){
     const bytes=await obtain(name,local);
     if(blobSha(bytes)!==expected)throw Error(`${name}: Git blob SHA mismatch; no files replaced`);
     fs.writeFileSync(path.join(stage,name),bytes,{flag:'wx'});
   }
   const js=fs.readFileSync(path.join(stage,'app.js'),'utf8');
   const html=fs.readFileSync(path.join(stage,'index.html'),'utf8');
   if(!js.includes('Native UI derived from 93e034f22abe3fdc96f6b7d070821f3c465e91de')||/createPFDemoLibrary|window\.fetch\s*=/.test(js)||!html.includes('src="app.js"'))throw Error('Unexpected production assets');
   const checked=spawnSync(process.execPath,['--check',path.join(stage,'app.js')],{stdio:'inherit'});
   if(checked.status!==0)throw Error('JavaScript syntax check failed');
   const previous=new Map(Object.keys(assets).map(name=>[name,fs.readFileSync(path.join(destination,name))]));
   const backup=path.join(root,'.native-ui-original');
   if(!fs.existsSync(backup)){fs.mkdirSync(backup);for(const [name,bytes] of previous)fs.writeFileSync(path.join(backup,name),bytes,{flag:'wx'});}
   const changed=[];
   try{for(const name of Object.keys(assets)){changed.push(name);fs.copyFileSync(path.join(stage,name),path.join(destination,name));if(blobSha(fs.readFileSync(path.join(destination,name)))!==assets[name])throw Error(`${name}: verification after copy failed`);}}
   catch(error){for(const name of changed)fs.writeFileSync(path.join(destination,name),previous.get(name));throw error;}
   console.log('Native desktop assets installed and verified at '+commit+'\nOriginal desktop assets retained in .native-ui-original.');
 }finally{fs.rmSync(stage,{recursive:true,force:true});}
}
main().catch(error=>{console.error('Preparation stopped:',error.message);process.exitCode=1;});
