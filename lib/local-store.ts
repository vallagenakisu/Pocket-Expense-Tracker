export type Kind = 'expense' | 'income';
export type Tx = { id:string; kind:Kind; title:string; category:string; amount:number; date:string; note?:string; synced?:boolean };
export type DeletedTransaction = {id:string;deleted_at:string};
export type Category = { id:string; name:string; icon:string; color:string; kind:Kind|'both' };
export type Goal = {id:string;name:string;target:number;saved:number;frequency:'daily'|'monthly'|'yearly';created_at:string};
let activeUserId:string|null=null;
const VERSION=3;
function openDB():Promise<IDBDatabase>{if(!activeUserId)return Promise.reject(new Error('Sign in before opening local data.'));return new Promise((resolve,reject)=>{const req=indexedDB.open(`pocket-ledger-${activeUserId}`,VERSION);req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains('transactions'))db.createObjectStore('transactions',{keyPath:'id'});if(!db.objectStoreNames.contains('categories'))db.createObjectStore('categories',{keyPath:'id'});if(!db.objectStoreNames.contains('goals'))db.createObjectStore('goals',{keyPath:'id'});if(!db.objectStoreNames.contains('deletedTransactions'))db.createObjectStore('deletedTransactions',{keyPath:'id'});};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
async function all<T>(store:string):Promise<T[]>{const db=await openDB();return new Promise((resolve,reject)=>{const req=db.transaction(store).objectStore(store).getAll();req.onsuccess=()=>resolve(req.result as T[]);req.onerror=()=>reject(req.error);});}
async function put<T extends {id:string}>(store:string,item:T){const db=await openDB();return new Promise<void>((resolve,reject)=>{const req=db.transaction(store,'readwrite').objectStore(store).put(item);req.onsuccess=()=>resolve();req.onerror=()=>reject(req.error);});}
export const localStore={
  setUser:(id:string|null)=>{activeUserId=id;},
  transactions:()=>all<Tx>('transactions'),
  deletedTransactions:()=>all<DeletedTransaction>('deletedTransactions'),
  categories:()=>all<Category>('categories'),
  goals:()=>all<Goal>('goals'),
  saveTransaction:(t:Tx)=>put('transactions',t),
  deleteTransaction:async(id:string)=>{const db=await openDB();await new Promise<void>((resolve,reject)=>{const tx=db.transaction(['transactions','deletedTransactions'],'readwrite');tx.objectStore('transactions').delete(id);tx.objectStore('deletedTransactions').put({id,deleted_at:new Date().toISOString()} satisfies DeletedTransaction);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});},
  clearDeletedTransaction:async(id:string)=>{const db=await openDB();await new Promise<void>((resolve,reject)=>{const tx=db.transaction('deletedTransactions','readwrite');tx.objectStore('deletedTransactions').delete(id);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});},
  saveCategory:(c:Category)=>put('categories',c),
  saveGoal:(g:Goal)=>put('goals',g),
};
