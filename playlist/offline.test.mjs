import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const context=vm.createContext({});
vm.runInContext(await readFile(new URL('./offline-db.js',import.meta.url),'utf8'),context);
const range=context.PlaylistOfflineDB.range;
const plain=value=>JSON.parse(JSON.stringify(value));
test('offline media ranges handle Safari probes, suffix requests and chunk boundaries',()=>{
  assert.deepEqual(plain(range('bytes=0-1',9000000)),{start:0,end:1,partial:true});
  assert.deepEqual(plain(range('bytes=2097150-2097155',9000000)),{start:2097150,end:2097155,partial:true});
  assert.deepEqual(plain(range('bytes=-100',9000000)),{start:8999900,end:8999999,partial:true});
  assert.deepEqual(plain(range(null,9000000)),{start:0,end:8999999,partial:false});
  for(const header of ['bytes=9000000-','bytes=1-0','bytes=-0','bytes=0-1,5-6','bytes=-'])assert.throws(()=>range(header,9000000));
});
