export type Kind = 'expense' | 'income';
export type Tx = { id:string; kind:Kind; title:string; category:string; amount:number; date:string; note?:string; syncRevision?:number };
export type DeletedTransaction = {id:string;deleted_at:string;syncRevision?:number};
export type Category = { id:string; name:string; icon:string; color:string; kind:Kind|'both'; syncRevision?:number };
export type Goal = {id:string;name:string;target:number;saved:number;frequency:'daily'|'monthly'|'yearly';created_at:string;syncRevision?:number};
export type SyncEntity='transactions'|'categories'|'savings_goals';
export type SyncMutation={key:string;entity:SyncEntity;entity_id:string;mutation_id:string;operation:'upsert'|'delete';expected_revision:number;payload:Record<string,unknown>|null;created_at:string};
export type SyncConflict={key:string;entity:SyncEntity;entity_id:string;local:Record<string,unknown>|null;local_operation?:'upsert'|'delete';remote:Record<string,unknown>|null;remote_revision:number|null;reason:'changed-remotely'|'deleted-remotely'|'legacy-local-only'|'legacy-delete';created_at:string};
let activeUserId:string|null=null;
const VERSION=4;
const tableFor=(entity:SyncEntity)=>entity==='transactions'?'transactions':entity==='categories'?'categories':'goals';
const entityKey=(entity:SyncEntity,id:string)=>`${entity}:${id}`;
function openDB():Promise<IDBDatabase>{if(!activeUserId)return Promise.reject(new Error('Sign in before opening local data.'));return new Promise((resolve,reject)=>{const req=indexedDB.open(`pocket-ledger-${activeUserId}`,VERSION);req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains('transactions'))db.createObjectStore('transactions',{keyPath:'id'});if(!db.objectStoreNames.contains('categories'))db.createObjectStore('categories',{keyPath:'id'});if(!db.objectStoreNames.contains('goals'))db.createObjectStore('goals',{keyPath:'id'});if(!db.objectStoreNames.contains('deletedTransactions'))db.createObjectStore('deletedTransactions',{keyPath:'id'});if(!db.objectStoreNames.contains('syncOutbox'))db.createObjectStore('syncOutbox',{keyPath:'key'});if(!db.objectStoreNames.contains('syncConflicts'))db.createObjectStore('syncConflicts',{keyPath:'key'});};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
async function all<T>(store:string):Promise<T[]>{const db=await openDB();return new Promise((resolve,reject)=>{const req=db.transaction(store).objectStore(store).getAll();req.onsuccess=()=>resolve(req.result as T[]);req.onerror=()=>reject(req.error);});}
async function put<T>(store:string,item:T){const db=await openDB();return new Promise<void>((resolve,reject)=>{const req=db.transaction(store,'readwrite').objectStore(store).put(item);req.onsuccess=()=>resolve();req.onerror=()=>reject(req.error);});}
function atomic(stores:string[],run:(tx:IDBTransaction)=>void):Promise<void>{return openDB().then(db=>new Promise<void>((resolve,reject)=>{const tx=db.transaction(stores,'readwrite');run(tx);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);}));}
function makeMutation(entity:SyncEntity,id:string,operation:'upsert'|'delete',expected_revision:number,payload:Record<string,unknown>|null):SyncMutation{return {key:entityKey(entity,id),entity,entity_id:id,mutation_id:crypto.randomUUID(),operation,expected_revision,payload,created_at:new Date().toISOString()};}
function queueUpsert<T extends {id:string;syncRevision?:number}>(entity:SyncEntity,item:T){const store=tableFor(entity);const next={...item};delete next.syncRevision;return atomic([store,'syncOutbox'],tx=>{tx.objectStore(store).put({...item,syncRevision:item.syncRevision??0});tx.objectStore('syncOutbox').put(makeMutation(entity,item.id,'upsert',item.syncRevision??0,next as Record<string,unknown>));});}
function queueDelete(entity:SyncEntity,id:string,payload:Record<string,unknown>|null,revision:number){const store=tableFor(entity);return atomic([store,'syncOutbox',...(entity==='transactions'?['deletedTransactions']:[])],tx=>{tx.objectStore(store).delete(id);if(entity==='transactions')tx.objectStore('deletedTransactions').put({id,deleted_at:new Date().toISOString(),syncRevision:revision});const outbox=tx.objectStore('syncOutbox');const get=outbox.get(entityKey(entity,id));get.onsuccess=()=>{const previous=get.result as SyncMutation|undefined;if(previous?.operation==='upsert'&&previous.expected_revision===0){outbox.delete(previous.key);if(entity==='transactions')tx.objectStore('deletedTransactions').delete(id);return;}outbox.put(makeMutation(entity,id,'delete',revision,payload));};});}
export const localStore={
  setUser:(id:string|null)=>{activeUserId=id;},
  transactions:()=>all<Tx>('transactions'),
  deletedTransactions:()=>all<DeletedTransaction>('deletedTransactions'),
  categories:()=>all<Category>('categories'),
  goals:()=>all<Goal>('goals'),
  saveTransaction:(t:Tx)=>queueUpsert('transactions',t),
  saveRemoteTransaction:(t:Tx)=>put('transactions',t),
  removeRemoteTransaction:(id:string)=>atomic(['transactions'],tx=>{tx.objectStore('transactions').delete(id);}),
  deleteTransaction:(t:Tx)=>queueDelete('transactions',t.id,t as unknown as Record<string,unknown>,t.syncRevision??0),
  clearDeletedTransaction:async(id:string)=>{const db=await openDB();await new Promise<void>((resolve,reject)=>{const tx=db.transaction('deletedTransactions','readwrite');tx.objectStore('deletedTransactions').delete(id);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});},
  saveCategory:(c:Category)=>queueUpsert('categories',c),
  saveRemoteCategory:(c:Category)=>put('categories',c),
  removeRemoteCategory:(id:string)=>atomic(['categories'],tx=>{tx.objectStore('categories').delete(id);}),
  saveGoal:(g:Goal)=>queueUpsert('savings_goals',g),
  saveRemoteGoal:(g:Goal)=>put('goals',g),
  removeRemoteGoal:(id:string)=>atomic(['goals'],tx=>{tx.objectStore('goals').delete(id);}),
  pendingMutations:()=>all<SyncMutation>('syncOutbox'),
  conflicts:()=>all<SyncConflict>('syncConflicts'),
  recordConflict:(conflict:SyncConflict)=>put('syncConflicts',conflict),
  resolveConflict:async(conflict:SyncConflict,choice:'local'|'remote')=>{
    const store=tableFor(conflict.entity);const db=await openDB();
    await new Promise<void>((resolve,reject)=>{const tx=db.transaction([store,'syncOutbox','syncConflicts',...(conflict.entity==='transactions'?['deletedTransactions']:[])],'readwrite');const records=tx.objectStore(store),outbox=tx.objectStore('syncOutbox');
      if(choice==='remote'){
        outbox.delete(conflict.key);
        if(conflict.remote)records.put({...conflict.remote,syncRevision:conflict.remote_revision??0});else records.delete(conflict.entity_id);
        if(conflict.entity==='transactions')tx.objectStore('deletedTransactions').delete(conflict.entity_id);
      }else if(conflict.reason==='deleted-remotely'){
        outbox.delete(conflict.key);
        if(conflict.entity==='transactions')tx.objectStore('deletedTransactions').delete(conflict.entity_id);
        if(conflict.local){const copy={...conflict.local,id:crypto.randomUUID(),syncRevision:0};const {syncRevision,...payload}=copy;records.put(copy);outbox.put(makeMutation(conflict.entity,copy.id,'upsert',0,payload));}
      }else if(conflict.local_operation==='delete'||conflict.reason==='legacy-delete'){
        const revision=conflict.remote_revision??0;records.delete(conflict.entity_id);outbox.put(makeMutation(conflict.entity,conflict.entity_id,'delete',revision,null));
        if(conflict.entity==='transactions')tx.objectStore('deletedTransactions').put({id:conflict.entity_id,deleted_at:new Date().toISOString(),syncRevision:revision});
      }else{
        const revision=conflict.remote_revision??0;
        if(conflict.local)records.put({...conflict.local,syncRevision:revision});
        const previousRequest=outbox.get(conflict.key);previousRequest.onsuccess=()=>{const previous=previousRequest.result as SyncMutation|undefined;if(previous){outbox.put({...previous,mutation_id:crypto.randomUUID(),expected_revision:revision});}else if(conflict.local){const {syncRevision,...payload}=conflict.local;records.put({...conflict.local,syncRevision:revision});outbox.put(makeMutation(conflict.entity,conflict.entity_id,'upsert',revision,payload));}};
        if(conflict.reason==='legacy-delete')previousRequest.onsuccess=()=>{outbox.put(makeMutation(conflict.entity,conflict.entity_id,'delete',revision,null));};
      }
      tx.objectStore('syncConflicts').delete(conflict.key);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
    });
  },
  acknowledgeMutation:async(mutation:SyncMutation,response:{status:string;revision?:number;record?:Record<string,unknown>|null})=>{
    const store=tableFor(mutation.entity);const db=await openDB();
    await new Promise<void>((resolve,reject)=>{const tx=db.transaction([store,'syncOutbox',...(mutation.entity==='transactions'?['deletedTransactions']:[])],'readwrite');const outbox=tx.objectStore('syncOutbox'),get=outbox.get(mutation.key);get.onsuccess=()=>{const current=get.result as SyncMutation|undefined;
        if(response.status==='applied'||response.status==='deleted'){
          if(current?.mutation_id===mutation.mutation_id){outbox.delete(mutation.key);if(response.record)tx.objectStore(store).put({...response.record,syncRevision:response.revision});if(response.status==='deleted'&&mutation.entity==='transactions')tx.objectStore('deletedTransactions').delete(mutation.entity_id);}
          else if(current){outbox.put({...current,expected_revision:response.revision??current.expected_revision});const record=tx.objectStore(store).get(mutation.entity_id);record.onsuccess=()=>{if(record.result)tx.objectStore(store).put({...record.result,syncRevision:response.revision});};}
        }else if(response.status==='conflict'||response.status==='deleted_remotely'){
        if(current?.mutation_id===mutation.mutation_id){outbox.delete(mutation.key);tx.objectStore('syncConflicts').put({key:mutation.key,entity:mutation.entity,entity_id:mutation.entity_id,local:mutation.operation==='delete'?null:mutation.payload,local_operation:mutation.operation,remote:response.record??null,remote_revision:response.revision??null,reason:response.status==='deleted_remotely'?'deleted-remotely':'changed-remotely',created_at:new Date().toISOString()} satisfies SyncConflict);}
        }
      };tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
    });
  },
};
