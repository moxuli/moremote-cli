import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

test('a closed launcher pipe disconnects the retained supervisor and forwards its exit', {timeout:10000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'moremote-owner-'));
 const entry=join(root,'retained service.cjs');
 const owner=fileURLToPath(new URL('../bin/moremote-windows-service-owner.cjs',import.meta.url));
 await writeFile(entry,`
  const idle=setInterval(()=>{},10000);
  process.once('disconnect',()=>{clearInterval(idle);process.exitCode=23});
  console.log(JSON.stringify(process.argv.slice(2)));
 `);
 const child=spawn(process.execPath,[owner,entry,'run','--data-dir',root],{stdio:'pipe',windowsHide:true});
 try{
  const receipt=once(child,'close');
  const [line]=await once(child.stdout,'data');
  assert.deepEqual(JSON.parse(String(line)),['run','--data-dir',root]);
  child.stdin.end();
  assert.deepEqual(await receipt,[23,null]);
 }finally{
  child.stdin.destroy();
  await rm(root,{recursive:true,force:true});
 }
});
