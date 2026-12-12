'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { Category, Goal, Kind, localStore, SyncConflict, SyncEntity, SyncMutation, Tx } from '@/lib/local-store';
import { supabase } from '@/lib/supabase';
import type { Session } from '@supabase/supabase-js';
const seedCategories:Category[]=[{id:'food',name:'Food & dining',icon:'◒',color:'#e6a277',kind:'expense'},{id:'transport',name:'Transport',icon:'↗',color:'#80a9a0',kind:'expense'},{id:'utilities',name:'Utilities',icon:'⌁',color:'#9298c2',kind:'expense'},{id:'shopping',name:'Shopping',icon:'◇',color:'#d18da3',kind:'expense'},{id:'health',name:'Health',icon:'✳',color:'#b5a16c',kind:'expense'},{id:'other',name:'Other',icon:'✦',color:'#9a9a8e',kind:'expense'}];
const seedTx:Tx[]=[{id:'1',kind:'expense',title:'Dinner at Nori',category:'Food & dining',amount:1240,date:'2026-12-04'},{id:'2',kind:'expense',title:'Ride home',category:'Transport',amount:380,date:'2026-12-04'},{id:'3',kind:'expense',title:'Electricity bill',category:'Utilities',amount:2850,date:'2026-12-03'},{id:'4',kind:'expense',title:'Coffee & pastry',category:'Food & dining',amount:460,date:'2026-12-03'},{id:'5',kind:'income',title:'Monthly allowance',category:'Income',amount:45000,date:'2026-12-01'},{id:'6',kind:'expense',title:'Groceries',category:'Food & dining',amount:3260,date:'2026-12-01'},{id:'7',kind:'expense',title:'Pharmacy',category:'Health',amount:720,date:'2026-11-30'},{id:'8',kind:'expense',title:'New headphones',category:'Shopping',amount:5400,date:'2026-11-28'}];
const money=(v:number)=>new Intl.NumberFormat('en-BD',{style:'currency',currency:'BDT',maximumFractionDigits:0}).format(v);
type RemoteSyncRow=Record<string,any>&{id:string;sync_revision:number};
function comparable(entity:SyncEntity,value:Record<string,any>){if(entity==='transactions')return {id:value.id,kind:value.kind,title:value.title,category:value.category,amount:Number(value.amount),date:String(value.date).slice(0,10),note:value.note??null};if(entity==='categories')return {id:value.id,name:value.name,icon:value.icon,color:value.color,kind:value.kind};return {id:value.id,name:value.name,target:Number(value.target),saved:Number(value.saved),frequency:value.frequency,created_at:value.created_at};}
function sameRecord(entity:SyncEntity,a:Record<string,any>,b:Record<string,any>){return JSON.stringify(comparable(entity,a))===JSON.stringify(comparable(entity,b));}
function localFromRemote(entity:SyncEntity,row:RemoteSyncRow){if(entity==='transactions')return {id:row.id,kind:row.kind,title:row.title,category:row.category,amount:Number(row.amount),date:String(row.date).slice(0,10),note:row.note??undefined,syncRevision:Number(row.sync_revision)} as Tx|Category|Goal;if(entity==='categories')return {id:row.id,name:row.name,icon:row.icon,color:row.color,kind:row.kind,syncRevision:Number(row.sync_revision)} as Category;return {id:row.id,name:row.name,target:Number(row.target),saved:Number(row.saved),frequency:row.frequency,created_at:row.created_at,syncRevision:Number(row.sync_revision)} as Goal;}

export default function Home(){const [passwordRecovery,setPasswordRecovery]=useState(false),[tab,setTab]=useState('Home'),[shown,setShown]=useState(10),[tx,setTx]=useState<Tx[]>([]),[cats,setCats]=useState(seedCategories),[goals,setGoals]=useState<Goal[]>([]),[syncConflicts,setSyncConflicts]=useState<SyncConflict[]>([]),[modal,setModal]=useState<'expense'|'income'|'category'|'goal'|'contribution'|'edit'|'delete'|null>(null),[activeExpense,setActiveExpense]=useState<Tx|null>(null),[openExpenseId,setOpenExpenseId]=useState<string|null>(null),[online,setOnline]=useState(true),[syncing,setSyncing]=useState(false),[syncMessage,setSyncMessage]=useState(''),[appUpdating,setAppUpdating]=useState(false),[appUpdateMessage,setAppUpdateMessage]=useState(''),[notice,setNotice]=useState(''),[signedIn,setSignedIn]=useState(false),[activeGoal,setActiveGoal]=useState<Goal|null>(null),[booting,setBooting]=useState(true),[authLoading,setAuthLoading]=useState(true);
const syncPromise=useRef<Promise<string|null>|null>(null),swRegistration=useRef<ServiceWorkerRegistration|null>(null),reloadAfterUpdate=useRef(false);
useEffect(()=>{
  let live=true;
  const up=()=>{const connected=navigator.onLine;setOnline(connected);if(connected)void syncAccount().then(error=>{if(!error)setSyncMessage('Everything is up to date');});else setSyncMessage('Offline. Changes are saved on this device.');};
  const controllerChanged=()=>{if(reloadAfterUpdate.current){reloadAfterUpdate.current=false;window.location.reload();}};
  window.addEventListener('online',up);
  window.addEventListener('offline',up);
  if('serviceWorker'in navigator){
    navigator.serviceWorker.addEventListener('controllerchange',controllerChanged);
    navigator.serviceWorker.register('/sw.js').then(registration=>{if(live)swRegistration.current=registration;}).catch(()=>{});
  }
  if(!supabase){setAuthLoading(false);setBooting(false);}
  else{
    supabase.auth.getSession().then(({data})=>{if(live)void activateSession(data.session);});
    const {data:{subscription}}=supabase.auth.onAuthStateChange((event,session)=>{if(live&&event==='PASSWORD_RECOVERY')setPasswordRecovery(true);if(live&&(event==='INITIAL_SESSION'||event==='SIGNED_IN'||event==='SIGNED_OUT'||event==='PASSWORD_RECOVERY'))setTimeout(()=>void activateSession(session),0);});
    return()=>{live=false;subscription.unsubscribe();window.removeEventListener('online',up);window.removeEventListener('offline',up);if('serviceWorker'in navigator)navigator.serviceWorker.removeEventListener('controllerchange',controllerChanged);};
  }
  return()=>{live=false;window.removeEventListener('online',up);window.removeEventListener('offline',up);if('serviceWorker'in navigator)navigator.serviceWorker.removeEventListener('controllerchange',controllerChanged);};
},[]);
async function activateSession(session:Session|null){if(!session){localStore.setUser(null);setSignedIn(false);setTx([]);setGoals([]);setCats(seedCategories);setAuthLoading(false);setBooting(false);return;}localStore.setUser(session.user.id);setSignedIn(true);setAuthLoading(false);setBooting(true);try{const [savedTx,savedCats,savedGoals]=await Promise.all([localStore.transactions(),localStore.categories(),localStore.goals()]);setTx(savedTx.sort((a,b)=>b.date.localeCompare(a.date)));if(savedCats.length)setCats(savedCats);setGoals(savedGoals);}finally{setBooting(false);}if(navigator.onLine)void syncAccount().then(error=>{if(!error)setSyncMessage('Everything is up to date');});}

function syncFailure(action:string,error:{message?:string;code?:string;status?:number}) {
  const code=error.code||error.status;
  return `${action}${code?` (${code})`:''}: ${error.message||'Supabase rejected the request.'}`;
}
function syncAccount():Promise<string|null>{
  if(syncPromise.current)return syncPromise.current;
  const task=(async()=>{
    try{
      if(!supabase)return 'Supabase is not configured.';
      if(!navigator.onLine)return 'The device is offline.';
      const {data:{session},error}=await supabase.auth.getSession();
      if(error)return syncFailure('Read session',error);
      if(!session)return 'Your session expired. Sign in again.';
      localStore.setUser(session.user.id);
      const run=()=>syncAccountLocked(session.user.id);
      return navigator.locks?await navigator.locks.request(`pocket-sync-${session.user.id}`,{mode:'exclusive'},run):await run();
    }catch(error){return error instanceof Error?error.message:String(error);}
  })();
  syncPromise.current=task;
  return task.finally(()=>{if(syncPromise.current===task)syncPromise.current=null;});
}
async function syncAccountLocked(userId:string):Promise<string|null>{
  if(!supabase)return 'Supabase is not configured.';
  const pull=async()=>Promise.all([
    supabase!.from('transactions').select('*').eq('user_id',userId).order('date',{ascending:false}),
    supabase!.from('categories').select('*').eq('user_id',userId),
    supabase!.from('savings_goals').select('*').eq('user_id',userId),
    supabase!.from('sync_tombstones').select('entity,entity_id,revision').eq('user_id',userId),
  ]);
  const initial=await pull();
  const initialError=initial.find(result=>result.error)?.error;if(initialError)return syncFailure('Read cloud data (apply the sync migration first)',initialError);
  const remotes:Record<SyncEntity,RemoteSyncRow[]>={transactions:(initial[0].data??[]) as RemoteSyncRow[],categories:(initial[1].data??[]) as RemoteSyncRow[],savings_goals:(initial[2].data??[]) as RemoteSyncRow[]};
  const remoteMaps=new Map<SyncEntity,Map<string,RemoteSyncRow>>();for(const entity of ['transactions','categories','savings_goals'] as SyncEntity[])remoteMaps.set(entity,new Map(remotes[entity].map(row=>[row.id,row])));
  const initialDeleted=new Set((initial[3].data??[]).map((row:any)=>`${row.entity}:${row.entity_id}`));
  const pending=await localStore.pendingMutations();const pendingKeys=new Set(pending.map(item=>item.key));
  const conflictsAtStart=await localStore.conflicts();const conflictKeys=new Set(conflictsAtStart.map(item=>item.key));
  const localRows:Record<SyncEntity,Array<Record<string,any>>>={transactions:await localStore.transactions(),categories:await localStore.categories(),savings_goals:await localStore.goals()};
  // v3 caches have no server revision. Match exact rows; quarantine mismatches and local-only rows.
  for(const entity of ['transactions','categories','savings_goals'] as SyncEntity[]){
    for(const local of localRows[entity]){
      const key=`${entity}:${local.id}`;if(local.syncRevision!==undefined||pendingKeys.has(key)||conflictKeys.has(key))continue;
      const remote=remoteMaps.get(entity)!.get(local.id);
      if(remote&&sameRecord(entity,local,remote)){
        const value=localFromRemote(entity,remote);if(entity==='transactions')await localStore.saveRemoteTransaction(value as Tx);else if(entity==='categories')await localStore.saveRemoteCategory(value as Category);else await localStore.saveRemoteGoal(value as Goal);
      }else if(initialDeleted.has(key)){
        if(entity==='transactions')await localStore.removeRemoteTransaction(local.id);else if(entity==='categories')await localStore.removeRemoteCategory(local.id);else await localStore.removeRemoteGoal(local.id);
      }else{
        await localStore.recordConflict({key,entity,entity_id:local.id,local,remote:remote??null,remote_revision:remote?Number(remote.sync_revision):null,reason:remote?'changed-remotely':'legacy-local-only',created_at:new Date().toISOString()});
      }
    }
  }
  // Old deletion markers did not save their base revision; review instead of deleting newer cloud data.
  for(const deleted of await localStore.deletedTransactions()){
    const key=`transactions:${deleted.id}`;if(pendingKeys.has(key)||conflictKeys.has(key))continue;
    const remote=remoteMaps.get('transactions')!.get(deleted.id);
    if(remote)await localStore.recordConflict({key,entity:'transactions',entity_id:deleted.id,local:null,remote,remote_revision:Number(remote.sync_revision),reason:'legacy-delete',created_at:new Date().toISOString()});
    else await localStore.clearDeletedTransaction(deleted.id);
  }
  // Drain queued edits, including one made while its previous mutation was in flight.
  const attempted=new Set<string>();
  for(let round=0;round<10;round++){
    const batch=(await localStore.pendingMutations()).filter(item=>!attempted.has(item.mutation_id));if(!batch.length)break;
    for(const mutation of batch){
      if(!navigator.onLine)return 'The device went offline during sync.';
      attempted.add(mutation.mutation_id);
      const {data,error}=await supabase.rpc('sync_apply_mutation',{p_entity:mutation.entity,p_entity_id:mutation.entity_id,p_mutation_id:mutation.mutation_id,p_expected_revision:mutation.expected_revision,p_operation:mutation.operation,p_payload:mutation.payload});
      if(error)return syncFailure(`Sync ${mutation.entity}`,error);
      const response=data as {status:string;revision?:number;record?:Record<string,unknown>|null};
      if(!response||!['applied','deleted','conflict','deleted_remotely'].includes(response.status))return `Sync ${mutation.entity}: Supabase returned an invalid result.`;
      await localStore.acknowledgeMutation(mutation,response);
    }
  }
  const final=await pull();const finalError=final.find(result=>result.error)?.error;if(finalError)return syncFailure('Refresh cloud data',finalError);
  const finalRows:Record<SyncEntity,RemoteSyncRow[]>={transactions:(final[0].data??[]) as RemoteSyncRow[],categories:(final[1].data??[]) as RemoteSyncRow[],savings_goals:(final[2].data??[]) as RemoteSyncRow[]};
  const finalDeleted=new Set((final[3].data??[]).map((row:any)=>`${row.entity}:${row.entity_id}`));
  const latestOutbox=new Set((await localStore.pendingMutations()).map(item=>item.key));const blocked=new Set((await localStore.conflicts()).map(item=>item.key));
  for(const entity of ['transactions','categories','savings_goals'] as SyncEntity[]){
    const remoteMap=new Map(finalRows[entity].map(row=>[row.id,row]));
    for(const row of finalRows[entity]){const key=`${entity}:${row.id}`;if(latestOutbox.has(key)||blocked.has(key))continue;const value=localFromRemote(entity,row);if(entity==='transactions')await localStore.saveRemoteTransaction(value as Tx);else if(entity==='categories')await localStore.saveRemoteCategory(value as Category);else await localStore.saveRemoteGoal(value as Goal);}
    for(const local of localRows[entity]){const key=`${entity}:${local.id}`;if(latestOutbox.has(key)||blocked.has(key)||remoteMap.has(local.id)||!finalDeleted.has(key))continue;if(entity==='transactions')await localStore.removeRemoteTransaction(local.id);else if(entity==='categories')await localStore.removeRemoteCategory(local.id);else await localStore.removeRemoteGoal(local.id);}
  }
  const [savedTx,savedCats,savedGoals,savedConflicts]=await Promise.all([localStore.transactions(),localStore.categories(),localStore.goals(),localStore.conflicts()]);
  setTx(savedTx.sort((a,b)=>b.date.localeCompare(a.date)));if(savedCats.length)setCats(savedCats);setGoals(savedGoals);setSyncConflicts(savedConflicts);
  return (await localStore.pendingMutations()).length?'New local changes are still being saved. Tap Sync again in a moment.':null;
}
async function syncNow(){
  if(syncing)return;
  setSyncing(true);
  let message:string;
  if(!navigator.onLine){
    message='Offline. Changes are saved here and will sync when you reconnect.';
  } else {
    const error=await syncAccount();message=error?`Sync failed · ${error}`:'Everything is up to date';
  }
  setSyncing(false);
  setSyncMessage(message);
  setNotice(message);
  setTimeout(()=>setNotice(''),3200);
}
async function updateApp(){
  if(appUpdating)return;
  if(!('serviceWorker'in navigator)){setAppUpdateMessage('App updates are not available in this browser.');return;}
  if(!navigator.onLine){setAppUpdateMessage('Connect to the internet to check for an app update.');return;}
  setAppUpdating(true);
  setAppUpdateMessage('Checking for an update…');
  try{
    const registration=swRegistration.current??await navigator.serviceWorker.ready;
    swRegistration.current=registration;
    if(!registration.waiting)await registration.update();
    let waitingWorker=registration.waiting;
    const installingWorker=registration.installing;
    if(!waitingWorker&&installingWorker){
      waitingWorker=await new Promise<ServiceWorker|null>(resolve=>{
        let settled=false;
        const finish=(worker:ServiceWorker|null)=>{if(settled)return;settled=true;installingWorker.removeEventListener('statechange',onStateChange);clearTimeout(timeout);resolve(worker);};
        const onStateChange=()=>{if(installingWorker.state==='installed')finish(registration.waiting??installingWorker);else if(installingWorker.state==='redundant')finish(registration.waiting);};
        const timeout=setTimeout(()=>finish(registration.waiting),20000);
        installingWorker.addEventListener('statechange',onStateChange);
        onStateChange();
      });
    }
    if(waitingWorker&&navigator.serviceWorker.controller){
      reloadAfterUpdate.current=true;
      setAppUpdateMessage('Installing the update…');
      waitingWorker.postMessage({type:'SKIP_WAITING'});
    }else{
      setAppUpdateMessage('Pocket is already up to date.');
    }
  }catch{
    setAppUpdateMessage('Could not check for updates. Try again when you are online.');
  }finally{
    setAppUpdating(false);
  }
}
const spent=useMemo(()=>tx.filter(t=>t.kind==='expense').reduce((a,t)=>a+t.amount,0),[tx]);const income=useMemo(()=>tx.filter(t=>t.kind==='income').reduce((a,t)=>a+t.amount,0),[tx]);const monthSpend=tx.filter(t=>t.kind==='expense'&&t.date.startsWith('2026-12')).reduce((a,t)=>a+t.amount,0);const maxCat=Math.max(...cats.map(c=>tx.filter(t=>t.category===c.name&&t.kind==='expense').reduce((s,t)=>s+t.amount,0)),1);
async function addTx(title:string,amount:number,category:string,kind:Kind,note:string){const item:Tx={id:crypto.randomUUID(),title,amount,category,kind,note,date:(()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`})(),syncRevision:0};const next=[item,...tx];setTx(next);await localStore.saveTransaction(item);if(signedIn&&navigator.onLine)void syncAccount();setModal(null);setNotice('Saved on this device');setTimeout(()=>setNotice(''),2500);}
async function updateExpense(expense:Tx,title:string,amount:number,category:string,note:string){const updated={...expense,title,amount,category,note};await localStore.saveTransaction(updated);setTx(current=>current.map(item=>item.id===expense.id?updated:item));setModal(null);setActiveExpense(null);setOpenExpenseId(null);setNotice('Expense updated');setTimeout(()=>setNotice(''),2500);if(signedIn&&navigator.onLine)void syncAccount();}
async function deleteExpense(expense:Tx){await localStore.deleteTransaction(expense);setTx(current=>current.filter(item=>item.id!==expense.id));setModal(null);setActiveExpense(null);setOpenExpenseId(null);setNotice(navigator.onLine?'Expense deleted':'Expense deleted · will sync when online');setTimeout(()=>setNotice(''),3000);if(signedIn&&navigator.onLine)void syncAccount();}
async function addGoal(name:string,target:number,frequency:Goal['frequency']){const item:Goal={id:crypto.randomUUID(),name,target,saved:0,frequency,created_at:new Date().toISOString()};const next=[...goals,item];setGoals(next);await localStore.saveGoal(item);if(signedIn&&navigator.onLine)void syncAccount();setModal(null);}
async function addSaving(goal:Goal,amount:number){const updated={...goal,saved:goal.saved+amount};const next=goals.map(g=>g.id===goal.id?updated:g);setGoals(next);await localStore.saveGoal(updated);if(signedIn&&navigator.onLine)void syncAccount();setModal(null);}
async function addCategory(name:string,iconName:string){const item:Category={id:crypto.randomUUID(),name,icon:iconName||'✦',color:'#9a9a8e',kind:'expense'};const next=[...cats,item];setCats(next);await localStore.saveCategory(item);if(signedIn&&navigator.onLine)void syncAccount();setModal(null);}
async function resolveSyncConflict(conflict:SyncConflict,choice:'local'|'remote'){await localStore.resolveConflict(conflict,choice);const [savedTx,savedCats,savedGoals,savedConflicts]=await Promise.all([localStore.transactions(),localStore.categories(),localStore.goals(),localStore.conflicts()]);setTx(savedTx.sort((a,b)=>b.date.localeCompare(a.date)));if(savedCats.length)setCats(savedCats);setGoals(savedGoals);setSyncConflicts(savedConflicts);if(choice==='local'&&navigator.onLine)void syncAccount();}
if(authLoading||booting)return <div className="boot-screen auth-loading" aria-label="Loading Pocket"><span className="boot-mark">p</span><span className="boot-spinner"/></div>;if(passwordRecovery)return <PasswordRecoveryGate onDone={()=>setPasswordRecovery(false)}/>;if(!supabase||!signedIn)return <AuthGate configured={!!supabase}/>;
return <main className="app-shell minimal"><aside className="rail"><a className="brand" href="#"><span className="brand-mark">p</span><span>Pocket</span></a><div className="rail-label">YOUR SPACE</div>{['Home','Goals','Reports','Sync'].map((x,i)=><button key={x} onClick={()=>setTab(x)} className={'rail-link '+(tab===x?'active':'')}><span className="nav-icon">{['⌂','☷','▥','↻'][i]}</span>{x}</button>)}<div className="rail-bottom"><div className="sync-pill"><i className={online?'online':''}/>{online?'All changes synced':'Offline · saved locally'}</div><button className="profile"><span className="avatar">S</span><span><b>Samira</b><small>Personal space</small></span><span className="dots">···</span></button></div></aside>
<section className="main"><div className="boot-screen" aria-label="Loading Pocket" hidden={!booting}><span className="boot-mark">p</span><span className="boot-spinner"/></div><header className="topbar"><div className="mobile-brand"><span className="brand-mark">p</span> Pocket</div><div className="breadcrumbs">Your space <span>/</span> <b>{tab}</b></div><div className="top-right"><span className="date-label">Thursday, 4 December</span><span className={'network '+(online?'':'off')}>{online?'● Online':'○ Offline'}</span><button className="signout" onClick={()=>void supabase?.auth.signOut()}>Sign out</button></div></header>
<div className="content simple-content" key={tab}>{tab==='Sync'&&<section className="sync-screen"><h1 className="simple-title">Cloud sync</h1><div className={'sync-orbit '+(syncing?'is-syncing':online?'is-online':'is-offline')}><span className="sync-orbit-ring" aria-hidden="true"/><button type="button" className="sync-orbit-button" onClick={()=>void syncNow()} disabled={syncing} aria-label={syncing?'Syncing with Supabase':'Sync now with Supabase'}><span className="sync-glyph" aria-hidden="true">↻</span><b>{syncing?'Syncing':'Sync'}</b></button></div><p className="sync-state" aria-live="polite">{syncing?'Syncing your data with Supabase…':syncMessage||(online?'Tap Sync to send local changes and refresh your data.':'You are offline. Your changes are saved on this device.')}</p><span className={'sync-connection '+(online?'connected':'disconnected')}>{online?'Connected to Supabase':'Offline · saved locally'}</span><section className="sync-conflicts" aria-live="polite">{syncConflicts.length>0&&<><h2>Changes to review</h2><p>These records changed on another device or predate conflict-safe sync.</p>{syncConflicts.map(conflict=><article className="sync-conflict" key={conflict.key}><div><b>{conflict.entity==='transactions'?(conflict.local as any)?.title||(conflict.remote as any)?.title||'Deleted expense':conflict.entity==='categories'?(conflict.local as any)?.name||(conflict.remote as any)?.name||'Category':(conflict.local as any)?.name||(conflict.remote as any)?.name||'Savings goal'}</b><small>{conflict.reason==='deleted-remotely'?'Cloud copy was deleted. Keeping yours will create a new record.':conflict.reason==='legacy-local-only'?'This device has a copy missing from the cloud.':conflict.reason==='legacy-delete'?'This device has a deletion the cloud does not have.':'Both devices changed this record.'}</small></div><div className="sync-conflict-actions"><button type="button" onClick={()=>void resolveSyncConflict(conflict,'remote')}>Use cloud</button><button type="button" onClick={()=>void resolveSyncConflict(conflict,'local')}>Keep this device</button></div></article>)}</>}</section><div className="app-update"><button type="button" className="app-update-button" onClick={()=>void updateApp()} disabled={appUpdating}>{appUpdating?'Updating…':'Update app'}</button><p className="app-update-message" aria-live="polite">{appUpdateMessage||'Check for and install the latest Pocket version.'}</p></div></section>}{tab==='Home'&&<div className="simple-actions"><button className="button ghost" onClick={()=>setModal('income')}>＋ Add money</button><button className="button dark" onClick={()=>setModal('expense')}>＋ Add expense</button></div>}{tab==='Goals'&&<><div className="goals-heading"><h1 className="simple-title">Savings goals</h1><button className="button dark" onClick={()=>setModal('goal')}>＋ New goal</button></div>{goals.length===0?<div className="panel empty-goals">No goals yet. Create one to start tracking your savings.</div>:<div className="goals-list">{goals.map(g=><article className="panel goal-card" key={g.id}><div className="goal-title"><div><h2>{g.name}</h2><p>{money(g.target)} / {g.frequency.replace(/ly$/,'')}</p></div><span>{Math.min(100,Math.round(g.saved/g.target*100))}%</span></div><div className="goal-progress"><i style={{width:`${Math.min(100,g.saved/g.target*100)}%`}}/></div><div className="goal-foot"><span>{money(g.saved)} saved</span><span>{money(Math.max(0,g.target-g.saved))} to go</span></div><button className="load-more" onClick={()=>{setActiveGoal(g);setModal('contribution')}}>＋ Add savings</button></article>)}</div>}</>}{tab==='Reports'&&<><h1 className="simple-title">Reports</h1><div className="panel report-card"><h2>Spending by category</h2>{cats.map(c=>{const value=tx.filter(t=>t.kind==='expense'&&t.category===c.name).reduce((a,t)=>a+t.amount,0);return <div className="bar-row" key={c.id}><div className="bar-label">{c.name}<b>{money(value)}</b></div><div className="bar-track"><i style={{width:`${Math.max(2,value/maxCat*100)}%`,background:c.color}}/></div></div>})}<h2 className="report-week">Spending trend</h2><div className="chart-bars report-chart">{['M','T','W','T','F','S','S'].map((d,i)=><div className="chart-col" key={i}><div className="chart-bar" style={{height:[35,58,42,79,50,24,16][i]+'%'}}/><small>{d}</small></div>)}</div></div></>}{tab==='Home'&&<><article className="balance-card simple-balance"><div className="card-top"><span>BALANCE</span><span>BDT</span></div><div className="balance-amount">{money(income-spent)}</div></article><section className="simple-history"><div className="history-heading"><h2>Recent expenses</h2><div className="history-tools"><span className="swipe-hint">Swipe left for actions</span><button className="more" onClick={()=>setModal('category')}>Categories</button></div></div><div className="transactions">{tx.filter(t=>t.kind==='expense').slice(0,shown).map(t=><SwipeExpenseRow key={t.id} tx={t} cats={cats} open={openExpenseId===t.id} onSwipe={open=>setOpenExpenseId(open?t.id:null)} onEdit={()=>{setActiveExpense(t);setOpenExpenseId(null);setModal('edit');}} onDelete={()=>{setActiveExpense(t);setOpenExpenseId(null);setModal('delete');}}/>)}</div>{tx.filter(t=>t.kind==='expense').length>shown&&<button className="load-more" onClick={()=>setShown(shown+10)}>Load more</button>}</section></>}</div>
<nav className="mobile-nav">{['Home','Goals','Reports','Sync'].map((x,i)=><button key={x} onClick={()=>setTab(x)} className={tab===x?'selected':''}><span>{['⌂','◎','▥','↻'][i]}</span>{x}</button>)}</nav>
{modal&&<div className="modal-backdrop" onClick={()=>setModal(null)}><div className="modal" onClick={e=>e.stopPropagation()}><button className="modal-close" onClick={()=>setModal(null)}>×</button>{modal==='edit'?(activeExpense?<TransactionForm kind="expense" cats={cats} initial={activeExpense} onSave={(title,amount,category,_kind,note)=>void updateExpense(activeExpense,title,amount,category,note)}/>:null):modal==='delete'?(activeExpense?<DeleteExpenseForm expense={activeExpense} onCancel={()=>setModal(null)} onConfirm={()=>void deleteExpense(activeExpense)}/>:null):modal==='goal'?<GoalForm onSave={addGoal}/>:modal==='contribution'?(activeGoal?<ContributionForm goal={activeGoal} onSave={addSaving}/>:null):modal==='category'?<CategoryForm onSave={addCategory}/>:<TransactionForm kind={modal} cats={cats} onSave={addTx}/>}</div></div>}{notice&&<div className="toast">✓ &nbsp; {notice}</div>}
</section></main>}
function SwipeExpenseRow({tx,cats,open,onSwipe,onEdit,onDelete}:{tx:Tx;cats:Category[];open:boolean;onSwipe:(open:boolean)=>void;onEdit:()=>void;onDelete:()=>void}) {
  const pointerStart=useRef<{x:number;y:number;offset:number;horizontal:boolean}|null>(null);
  const touchStart=useRef<{x:number;y:number}|null>(null);
  const [dragOffset,setDragOffset]=useState<number|null>(null),[dragging,setDragging]=useState(false);
  const category=cats.find(item=>item.name===tx.category);
  function finishSwipe(start:{x:number;y:number}|null,x:number,y:number){if(!start)return;const deltaX=x-start.x,deltaY=y-start.y;if(Math.abs(deltaX)<36||Math.abs(deltaX)<Math.abs(deltaY)*1.2)return;onSwipe(deltaX<0);}
  function onKeyDown(event:KeyboardEvent<HTMLDivElement>) {
    if(event.key==='ArrowLeft') {event.preventDefault();onSwipe(true);}
    if(event.key==='ArrowRight'||event.key==='Escape') {event.preventDefault();onSwipe(false);}
  }
  return <div className="expense-swipe-row">
    <div className="expense-actions" aria-hidden={!open}>
      <button type="button" className="expense-action edit" disabled={!open} tabIndex={open?0:-1} onClick={onEdit}>Edit</button>
      <button type="button" className="expense-action delete" disabled={!open} tabIndex={open?0:-1} onClick={onDelete}>Delete</button>
    </div>
    <div className={'transaction expense-swipe-surface'+(open?' is-open':'')+(dragging?' is-dragging':'')} style={dragOffset===null?undefined:{transform:`translate3d(${dragOffset}px,0,0)`}} role="group" tabIndex={0} aria-label={tx.title+', '+money(tx.amount)+', expense. Swipe left or press the left arrow for actions.'}
      onPointerDown={event=>{if(event.isPrimary&&event.button===0){pointerStart.current={x:event.clientX,y:event.clientY,offset:open?-144:0,horizontal:false};event.currentTarget.setPointerCapture(event.pointerId);}}}
      onPointerMove={event=>{const start=pointerStart.current;if(!start)return;const deltaX=event.clientX-start.x,deltaY=event.clientY-start.y;if(!start.horizontal){if(Math.abs(deltaX)<6||Math.abs(deltaX)<Math.abs(deltaY))return;start.horizontal=true;setDragging(true);}setDragOffset(Math.max(-144,Math.min(0,start.offset+deltaX)));}}
      onPointerUp={event=>{const start=pointerStart.current;pointerStart.current=null;if(!start)return;if(start.horizontal){setDragging(false);setDragOffset(null);onSwipe(start.offset+event.clientX-start.x<-72);}else finishSwipe(start,event.clientX,event.clientY);}}
      onPointerCancel={()=>{pointerStart.current=null;setDragging(false);setDragOffset(null);}}
      onTouchStart={event=>{if('PointerEvent'in window)return;const touch=event.touches[0];touchStart.current=touch?{x:touch.clientX,y:touch.clientY}:null;}}
      onTouchEnd={event=>{const start=touchStart.current,touch=event.changedTouches[0];touchStart.current=null;if(touch)finishSwipe(start,touch.clientX,touch.clientY);}}
      onTouchCancel={()=>{touchStart.current=null;}}
      onKeyDown={onKeyDown}>
      <span className="tx-icon" style={{background:(category?.color||'#aaa')+'22',color:category?.color||'#aaa'}}>{category?.icon||'•'}</span>
      <span className="tx-main"><b>{tx.title}</b><small>{tx.category} · {tx.date}</small></span>
      <span className="tx-amount">−{money(tx.amount)}</span>
    </div>
  </div>;
}

function TransactionForm({kind,cats,onSave,initial}:{kind:Kind;cats:Category[];onSave:(t:string,a:number,c:string,k:Kind,n:string)=>void;initial?:Tx}) {
  const [title,setTitle]=useState(initial?.title??'');
  const [amount,setAmount]=useState(initial?String(initial.amount):'');
  const [category,setCategory]=useState(initial?.category??(kind==='income'?'Income':cats[0]?.name||'Other'));
  const [note,setNote]=useState(initial?.note??'');
  return <form onSubmit={event=>{event.preventDefault();if(title.trim()&&Number(amount)>0)onSave(title.trim(),Number(amount),category,kind,note.trim());}}>
    <h2>{initial?'Edit expense':kind==='expense'?'Add an expense':'Add money'}</h2>
    <label>What was it for?<input required autoFocus placeholder={kind==='expense'?'e.g. Lunch at the market':'e.g. Monthly salary'} value={title} onChange={event=>setTitle(event.target.value)}/></label>
    <label>Amount <span className="currency-hint">BDT ৳</span><input required type="number" min="1" placeholder="0" value={amount} onChange={event=>setAmount(event.target.value)}/></label>
    <label>Category<select value={category} onChange={event=>setCategory(event.target.value)}>{kind==='income'?<option>Income</option>:cats.map(item=><option key={item.id}>{item.name}</option>)}</select></label>
    <label>Note <span className="optional">Optional</span><input placeholder="Anything you’d like to remember" value={note} onChange={event=>setNote(event.target.value)}/></label>
    <button className="button dark submit">{initial?'Save changes':kind==='expense'?'Save expense':'Save money'} <span>↗</span></button>
    <div className="local-note">⌁ &nbsp; Saved on this device, even offline</div>
  </form>;
}

function DeleteExpenseForm({expense,onCancel,onConfirm}:{expense:Tx;onCancel:()=>void;onConfirm:()=>void}) {
  return <div role="alertdialog" aria-modal="true" aria-labelledby="delete-expense-title" aria-describedby="delete-expense-copy">
    <h2 id="delete-expense-title">Delete this expense?</h2>
    <p className="form-sub" id="delete-expense-copy">“{expense.title}” · {money(expense.amount)}</p>
    <div className="delete-expense-actions">
      <button type="button" className="button ghost" onClick={onCancel}>Cancel</button>
      <button type="button" className="button danger" onClick={onConfirm}>Delete expense</button>
    </div>
  </div>;
}

function CategoryForm({onSave}:{onSave:(n:string,i:string)=>void}){const [name,setName]=useState(''),[icon,setIcon]=useState('✦');return <form onSubmit={e=>{e.preventDefault();if(name.trim())onSave(name.trim(),icon);}}><div className="eyebrow">MAKE IT YOURS</div><h2>New category</h2><p className="form-sub">Give a part of your life a little space.</p><label>Category name<input autoFocus required placeholder="e.g. Weekend trips" value={name} onChange={e=>setName(e.target.value)}/></label><label>Choose a symbol<select value={icon} onChange={e=>setIcon(e.target.value)}>{['✦','◒','↗','⌁','◇','✳','♡','☕','⌂'].map(x=><option key={x}>{x}</option>)}</select></label><button className="button dark submit">Create category <span>↗</span></button></form>}

function GoalForm({onSave}:{onSave:(name:string,target:number,frequency:Goal['frequency'])=>void}){const [name,setName]=useState(''),[target,setTarget]=useState(''),[frequency,setFrequency]=useState<Goal['frequency']>('monthly');return <form onSubmit={e=>{e.preventDefault();if(name.trim()&&+target>0)onSave(name.trim(),+target,frequency);}}><h2>New savings goal</h2><label>What are you saving for?<input autoFocus required placeholder="e.g. A new bike" value={name} onChange={e=>setName(e.target.value)}/></label><label>Saving target<input type="number" min="1" required placeholder="5000" value={target} onChange={e=>setTarget(e.target.value)}/></label><label>How often?<select value={frequency} onChange={e=>setFrequency(e.target.value as Goal['frequency'])}><option value="daily">Daily</option><option value="monthly">Monthly</option><option value="yearly">Yearly</option></select></label><button className="button dark submit">Create goal</button></form>}
function ContributionForm({goal,onSave}:{goal:Goal;onSave:(goal:Goal,amount:number)=>void}){const [amount,setAmount]=useState('');return <form onSubmit={e=>{e.preventDefault();if(+amount>0)onSave(goal,+amount);}}><h2>Add to {goal.name}</h2><label>Amount saved<input autoFocus required type="number" min="1" placeholder="0" value={amount} onChange={e=>setAmount(e.target.value)}/></label><button className="button dark submit">Add savings</button></form>}

function AuthGate({configured}:{configured:boolean}) {
  const [mode,setMode]=useState<'signin'|'signup'|'reset'>('signin');
  const [email,setEmail]=useState('');
  const [password,setPassword]=useState('');
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const [sending,setSending]=useState(false);

  function switchMode(next:'signin'|'signup'|'reset') {
    setMode(next);
    setMessage('');
    setError('');
  }

  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(!supabase)return;
    setSending(true);
    setMessage('');
    setError('');
    const normalizedEmail=email.trim();
    try {
      let authError:Error|null=null;
      if(mode==='signin') {
        const {error}=await supabase.auth.signInWithPassword({email:normalizedEmail,password});
        authError=error;
      } else if(mode==='signup') {
        const {error}=await supabase.auth.signUp({email:normalizedEmail,password});
        authError=error;
      } else {
        const {error}=await supabase.auth.resetPasswordForEmail(normalizedEmail,{redirectTo:location.origin});
        authError=error;
      }
      if(authError) {
        setError(authError.message);
        return;
      }
      if(mode==='signup') {
        setMessage('Check your email to confirm your account, then sign in.');
      } else if(mode==='reset') {
        setMessage('If an account exists for this email, a password reset link is on its way.');
      }
    } catch {
      setError('Could not reach Supabase. Check your connection and try again.');
    } finally {
      setSending(false);
    }
  }

  return <main className="auth-screen"><div className="auth-card">
    <div className="auth-brand"><span className="brand-mark">p</span><span>Pocket</span></div>
    {!configured ? <>
      <h1>Connect Supabase</h1>
      <p>Add the Supabase URL and publishable key to your environment to enable secure sign-in.</p>
      <code>NEXT_PUBLIC_SUPABASE_URL<br/>NEXT_PUBLIC_SUPABASE_ANON_KEY</code>
    </> : <>
      <h1>{mode==='signin'?'Welcome back':mode==='signup'?'Create your account':'Reset password'}</h1>
      <p>{mode==='signin'?'Sign in to see your Pocket account.':mode==='signup'?'Create an account to sync your money across devices.':'Enter your email and we’ll send a password reset link.'}</p>
      {mode!=='reset'&&<div className="auth-mode-switch" role="group" aria-label="Account action">
        <button type="button" className="auth-mode-button" aria-pressed={mode==='signin'} onClick={()=>switchMode('signin')}>Sign in</button>
        <button type="button" className="auth-mode-button" aria-pressed={mode==='signup'} onClick={()=>switchMode('signup')}>Create account</button>
      </div>}
      <form onSubmit={submit}>
        <label>Email address<input type="email" required autoComplete="email" placeholder="you@example.com" value={email} onChange={e=>setEmail(e.target.value)}/></label>
        {mode!=='reset'&&<label>Password<input type="password" required minLength={mode==='signup'?8:undefined} autoComplete={mode==='signup'?'new-password':'current-password'} placeholder={mode==='signup'?'At least 8 characters':'Your password'} value={password} onChange={e=>setPassword(e.target.value)}/></label>}
        {mode==='signin'&&<button type="button" className="auth-text-button" onClick={()=>switchMode('reset')}>Forgot password?</button>}
        <button className="button dark submit" disabled={sending}>{sending?'Please wait…':mode==='signin'?'Sign in':mode==='signup'?'Create account':'Send reset link'}</button>
      </form>
      {mode==='reset'&&<button type="button" className="auth-text-button auth-back" onClick={()=>switchMode('signin')}>Back to sign in</button>}
      {message&&<p className="auth-message" role="status">{message}</p>}
      {error&&<p className="auth-error" role="alert">{error}</p>}
    </>}
  </div></main>;
}

function PasswordRecoveryGate({onDone}:{onDone:()=>void}) {
  const [password,setPassword]=useState('');
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);

  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(!supabase)return;
    setSaving(true);
    setError('');
    try {
      const {error}=await supabase.auth.updateUser({password});
      if(error) {
        setError(error.message);
        return;
      }
      onDone();
    } catch {
      setError('Could not reach Supabase. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  }

  return <main className="auth-screen"><div className="auth-card">
    <div className="auth-brand"><span className="brand-mark">p</span><span>Pocket</span></div>
    <h1>Choose a new password</h1>
    <p>Use at least 8 characters for your Pocket account.</p>
    <form onSubmit={submit}>
      <label>New password<input type="password" required minLength={8} autoComplete="new-password" value={password} onChange={e=>setPassword(e.target.value)}/></label>
      <button className="button dark submit" disabled={saving}>{saving?'Saving…':'Update password'}</button>
    </form>
    {error&&<p className="auth-error" role="alert">{error}</p>}
  </div></main>;
}
