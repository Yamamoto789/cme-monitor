// Compiles replay/src/*.ts to the classic scripts in replay/*.js that build.py and the Node tests read.
// Types are erased in place, so names, comments, markers and statement order stay exactly as written.
//   node replay/compile.mjs           write replay/*.js
//   node replay/compile.mjs --types   refresh src/elements.d.ts from view.html only
//   node replay/compile.mjs --check   exit 1 if any generated file is out of date
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import blank from 'ts-blank-space';

const here=dirname(fileURLToPath(import.meta.url)),src=join(here,'src');
const mode=process.argv[2]??'';
if(!['','--types','--check'].includes(mode))throw Error('Unknown option '+mode);
const stale=[];
function emit(path,text){
  if(existsSync(path)&&readFileSync(path,'utf8')===text)return;
  if(mode==='--check')stale.push(path);
  else writeFileSync(path,text);
}

// Element ids and tags come from the page itself, so a typo in $('id') fails the type check.
const tags={a:'Anchor',aside:'',b:'',button:'Button',canvas:'Canvas',details:'Details',dialog:'Dialog',div:'Div',
  footer:'',form:'Form',h2:'Heading',h3:'Heading',input:'Input',label:'Label',nav:'',option:'Option',p:'Paragraph',
  section:'',select:'Select',small:'',span:'Span',strong:'',table:'Table',tbody:'TableSection'};
function elementTypes(){
  const seen=new Map(),html=readFileSync(join(here,'view.html'),'utf8').replace(/<script[\s\S]*?<\/script>/g,'');
  for(const [,tag,attributes] of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/g)){
    const id=/(?:^|\s)id=(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))/.exec(attributes);
    if(!id)continue;
    const name=id[1]??id[2]??id[3];
    if(!(tag in tags))throw Error('No element type for <'+tag+' id="'+name+'">');
    if(seen.has(name))throw Error('Duplicate id '+name);
    seen.set(name,'HTML'+tags[tag]+'Element');
  }
  return '// Generated from replay/view.html by replay/compile.mjs. Do not edit.\ninterface DeskElements {\n'+
    [...seen].map(([id,type])=>'  '+(/^[A-Za-z_$][\w$]*$/.test(id)?id:JSON.stringify(id))+':'+type+';\n').join('')+'}\n';
}

// ts-blank-space overwrites types with spaces. Close those gaps without touching any other character.
function squeeze(input,output){
  if(input.length!==output.length)throw Error('Type erasure changed the source length');
  const erased=new Uint8Array(input.length);
  for(let i=0;i<input.length;i++)if(input[i]!==output[i]&&/\s/.test(output[i]))erased[i]=1;
  const lines=[],header=/^(\/\/.*\n)*/.exec(input)[0].split('\n').length-1;
  let dropped=false;
  for(let start=0;start<=input.length;){
    let end=input.indexOf('\n',start);if(end<0)end=input.length;
    for(let i=start,last=-1;i<end;i++){
      if(erased[i]){if(last>=0)erased.fill(1,last,i);last=i}
      else if(!/\s/.test(input[i]))last=-1;
    }
    let text='',touched=false;
    for(let i=start;i<end;i++){
      if(!erased[i]){text+=output[i];continue}
      touched=true;
      while(erased[i+1]&&i+1<end)i++;
      if(/\S $/.test(text)&&(i+1>=end||/[\s).,;:?\]}]/.test(output[i+1])))text=text.slice(0,-1);
    }
    // An erased type alias leaves its semicolon. Keep it only where the next line could join the previous one.
    const alias=touched&&text.trim()===';'&&!/^\s*(?:[([`+\-]|\/(?![/*]))/.test(output.slice(end+1));
    if(!touched||text.trim()&&!alias){lines.push(text);dropped=false}
    else{
      // A comment directly above an erased declaration describes a type, so it goes too.
      if(!dropped)while(lines.length>header&&/^\s*(\/\/|\/\*.*\*\/$)/.test(lines.at(-1)))lines.pop();
      dropped=true;
    }
    start=end+1;
  }
  return lines.join('\n');
}
// Launchers and page builders look these up in the generated text. See dom_access.py and rithmic_live.py.
const required={
  'smart-dom':['const deadline=0; /* LOCAL_DOM_DEADLINE */'],
  footprint:['r.ritHeat?.(c,g)'],
  rithmic:['function ritSelect('],
  app:['/* LOCAL FEED */']
};
function compile(name){
  const input=readFileSync(join(src,name+'.ts'),'utf8');
  const output=blank(input,node=>{throw Error(name+'.ts uses syntax that cannot be erased: '+node.getText().slice(0,90))});
  for(const text of required[name]??[])if(output.split(text).length!==2)throw Error(name+'.ts must contain exactly once: '+text);
  return '// Generated from replay/src/'+name+'.ts by "npm run build". Do not edit.\n'+squeeze(input,output);
}

emit(join(src,'elements.d.ts'),elementTypes());
if(mode!=='--types'){
  const names=readdirSync(src).filter(f=>f.endsWith('.ts')&&!f.endsWith('.d.ts')).map(f=>f.slice(0,-3)).sort();
  for(const name of names)emit(join(here,name+'.js'),compile(name));
  if(!stale.length)console.log(names.length+' modules '+(mode==='--check'?'up to date':'compiled'));
}
if(stale.length){
  console.error('Out of date, run npm run build:\n'+stale.join('\n'));process.exitCode=1;
}
