import {test} from 'node:test';
import assert,{AssertionError} from 'node:assert/strict';
import {directoryFailure} from '../src/player-directory-publish.js';
test('private directory diagnostics identify failures without values, SQL or credentials',()=>{
 const invariant=new AssertionError({message:'Directory demo coverage mismatch',actual:['private-demo'],expected:['another-private-demo'],operator:'deepStrictEqual'});
 assert.deepEqual(directoryFailure(invariant,'install'),{error:'player_directory_failed',stage:'install',invariant:'demo_coverage'});
 assert.deepEqual(directoryFailure({code:'57014',message:'private query text',detail:'postgres://secret',query:'SELECT private'},'generate'),{error:'player_directory_failed',stage:'generate',sqlstate:'57014'});
 assert.deepEqual(directoryFailure(new AssertionError({actual:'private-value',expected:'secret-value',operator:'strictEqual'}),'inventory'),{error:'player_directory_failed',stage:'inventory',invariant:'validation'});
 assert.deepEqual(directoryFailure({code:'EACCES',path:'/private/secret'},'source_config'),{error:'player_directory_failed',stage:'source_config',io_error:'EACCES'});
});
