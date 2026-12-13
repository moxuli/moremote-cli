import test from 'node:test';
import assert from 'node:assert/strict';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {paseoHomePath} from '../src/config.ts';

test('PASEO_HOME expands exactly like Paseo: only ~ and a leading ~/',()=>{
 assert.equal(paseoHomePath('~'),homedir());
 assert.equal(paseoHomePath('~/agents'),join(homedir(),'agents'));
 assert.equal(paseoHomePath('~\\agents'),resolve('~\\agents'));
 assert.equal(paseoHomePath('rel/home'),resolve('rel/home'));
});
