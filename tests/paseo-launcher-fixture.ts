import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

/** Environment whose first `paseo` is this script. Without it a started runtime launches the Paseo installed on the machine. */
export async function paseoLauncher(root:string,source='process.exitCode=1'):Promise<{PATH:string}>{
 const bin=join(root,'bin'),script=join(root,'fake-paseo.mjs');await mkdir(bin,{mode:0o700});await writeFile(script,source,{mode:0o600});
 if(process.platform==='win32'){
  const cli=join(bin,'node_modules','@getpaseo','cli');await mkdir(join(cli,'bin'),{recursive:true});
  await writeFile(join(cli,'package.json'),JSON.stringify({name:'@getpaseo/cli',type:'module'}));
  await writeFile(join(cli,'bin','paseo'),`import ${JSON.stringify(pathToFileURL(script).href)};\n`);
 }else await writeFile(join(bin,'paseo'),`#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,{mode:0o755});
 return {PATH:`${bin}${process.platform==='win32'?';':':'}${process.env.PATH??''}`};
}
