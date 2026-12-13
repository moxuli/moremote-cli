import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

// A child process started without windowsHide opens a console window on Windows, so each call's
// own arguments (or the options object it names) must carry `windowsHide: true`.
const CALL=/(?<![\w.$])(?:(?:cp|childProcess|child_process)\.)?(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/g;
const HIDDEN=/windowsHide\s*:\s*true/;
const CLOSE:Record<string,string>={'(':')','[':']','{':'}'};

/** The balanced `(…)` or `{…}` starting at `open`, skipping strings and comments. */
function balanced(text:string,open:number){
 const stack:string[]=[];
 for(let i=open;i<text.length;i++){
  const ch=text[i];
  if(ch==='"'||ch==="'"||ch==='`'){for(i++;i<text.length&&text[i]!==ch;i++)if(text[i]==='\\')i++}
  else if(ch==='/'&&text[i+1]==='/'){i=text.indexOf('\n',i);if(i<0)break}
  else if(ch==='/'&&text[i+1]==='*')i=text.indexOf('*/',i)+1;
  else if(CLOSE[ch])stack.push(CLOSE[ch]);
  else if(ch===stack.at(-1)){stack.pop();if(!stack.length)return text.slice(open,i+1)}
 }
 return text.slice(open);
}

function unhiddenCalls(text:string){
 if(!/child_process/.test(text))return [];
 const offenders:string[]=[];
 for(const m of text.matchAll(CALL)){
  if(/function\s*$/.test(text.slice(Math.max(0,m.index-12),m.index)))continue;
  const args=balanced(text,m.index+m[0].length-1);
  let hidden=HIDDEN.test(args);
  const last=args.slice(1,-1).split(',').at(-1)?.trim()??'';
  if(!hidden&&/^[A-Za-z_$][\w$]*$/.test(last)){
   const def=text.match(new RegExp(`\\b${last}\\s*(?::[^=]+)?=\\s*\\{`));
   hidden=Boolean(def)&&HIDDEN.test(balanced(text,def!.index!+def![0].length-1));
  }
  if(!hidden)offenders.push(`${m[1]}@${text.slice(0,m.index).split('\n').length}`);
 }
 return offenders;
}

test('every child process the companion starts hides its window on Windows, call by call',()=>{
 const files=[...readdirSync('src').filter(f=>f.endsWith('.ts')).map(f=>join('src',f)),...readdirSync('bin').filter(f=>/\.(c?js|mjs)$/.test(f)).map(f=>join('bin',f))];
 assert.ok(files.some(f=>f.startsWith('bin')),'shipped launchers are scanned');
 const offenders=files.flatMap(f=>unhiddenCalls(readFileSync(f,'utf8')).map(c=>`${f}: ${c}`));
 assert.deepEqual(offenders,[]);
});

test('one hidden call never covers its unhidden neighbour; a named options object counts',()=>{
 const cp='import {spawn} from "node:child_process";\n';
 assert.deepEqual(unhiddenCalls(`${cp}spawn(a,[]);spawn(b,[],{windowsHide:true});`),['spawn@2']);
 assert.deepEqual(unhiddenCalls(`${cp}const opts={stdio:'ignore',windowsHide:true};\nspawn(a,[],opts);`),[]);
});
