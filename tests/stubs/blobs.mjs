const S=new Map();let n=0;globalThis.__BLOB=S;
export const __reset=()=>{S.clear()};export const __S=S;
export function getStore(){return{
 async get(k,o){const v=S.get(k);if(!v)return null;return o&&o.type==='json'?JSON.parse(v.d):v.d},
 async getWithMetadata(k,o){const v=S.get(k);if(!v)return null;return{data:JSON.parse(v.d),etag:v.e}},
 async setJSON(k,d,o={}){const v=S.get(k);if(o.onlyIfNew&&v)return{modified:false};if(o.onlyIfMatch&&(!v||v.e!==o.onlyIfMatch))return{modified:false};S.set(k,{d:JSON.stringify(d),e:'e'+(++n)});return{modified:true,etag:'e'+n}},
 async set(k,d){S.set(k,{d,e:'e'+(++n)})},async delete(k){S.delete(k)},
 async list(){return{blobs:[...S.keys()].map(key=>({key}))}}}}
