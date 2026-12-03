import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, writeBatch } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';


/* ===================== Estado & armazenamento ===================== */
// Toda a app vive num único objeto JSON organizado por coleções
// (ingredients, recipes, orders, customers, fairs...) para migrar 1:1 para Firestore.
let S = null;
let storageOk = true;
const ui = { view:'inicio', month:null, fairId:null, cart:[], pay:'dinheiro', received:'', orderFilter:'ativas', custQ:'', ingQ:'', ingKind:'todos', stats:{preset:'mes',gran:'auto',from:'',to:'',tab:'resumo',sort:'qty'}, prodFocus:null };

const FLAVORS = [
  ['Nutella','NUT','#6B3A22'],['Bueno','BUE','#D9B77A'],['Biscoff','BIS','#C47A3A'],['Pistache','PIS','#93AD5E'],
  ['Red Velvet','RED','#B3233A'],['Pink Lemonade','PNK','#E58AA0'],['Choco Chip','CHO','#A0672F'],['Triple Choc','TRI','#3B2016']
];
const STATUSES = [
  ['pendente','Pendente','warn'],['producao','Em produção','warn'],['pronta','Pronta',''],
  ['enviada','Enviada',''],['entregue','Entregue','ok'],['cancelada','Cancelada','bad']
];
const PAY = [['dinheiro','Dinheiro'],['mbway','MB Way'],['transferencia','Transferência'],['cartao','Cartão']];
const CHANNELS = [['instagram','Instagram'],['whatsapp','WhatsApp'],['outro','Outro']];
const BREAK_REASONS = ['Partiu','Rebentou no forno','Queimou','Oferta / degustação','Consumo próprio','Fora de validade','Outro'];
const FAIR_COSTS = [['inscricao','Inscrição'],['combustivel','Combustível'],['portagens','Portagens'],['estacionamento','Estacionamento'],['alimentacao','Alimentação']];

function seed(){
  return {
    schema:1,
    settings:{ boxPrice:0, shippingCharged:5.99, shippingCost:5.99, fees:{dinheiro:0,mbway:0,transferencia:0,cartao:0}, onlineMaterials:[], boxMaterials:[], theme:'auto', marginAlert:60, dormantDays:60, varCostPct:30, laborPct:50, pvpFactor:2, goalRevenue:0, goalProfit:0 },
    ingredients:[],
    recipes: FLAVORS.map(([name,code,color])=>({ id:uid(), name, code, color, seasonal:false, active:true, price:0, createdAt:today(),
      versions:[{v:1,date:today(),yield:1,items:[],packaging:[],notes:''}] })),
    stock:{}, movements:[], customers:[], orders:[], fairs:[], fixedCosts:[], counters:{order:0}
  };
}
function migrate(d){
  const b = seed();
  for (const k of Object.keys(b)) if (d[k] === undefined) d[k] = b[k];
  d.settings = Object.assign({}, b.settings, d.settings||{});
  d.settings.fees = Object.assign({}, b.settings.fees, d.settings.fees||{});
  for (const i of d.ingredients){ delete i.stock; delete i.minStock; }
  // stock antigo (massa + prontas) passa a um único número por sabor
  for (const k in d.stock){ const s=d.stock[k]; if (s && s.qty===undefined) d.stock[k]={qty:(s.massa||0)+(s.prontas||0)}; }
  if (d.prodDraft) delete d.prodDraft.type;
  return d;
}
/* ===================== Firebase: sincronização ===================== */
// Cada registo é um documento na sua coleção (ingredients/{id}, orders/{id}...);
// definições, stock e contadores vivem em meta/app. A app trabalha sobre o objeto S
// em memória e, a cada alteração, escreve só os documentos que mudaram.
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
let db;
try { db = initializeFirestore(fbApp, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
catch(e){ console.warn('Cache offline indisponível', e); db = getFirestore(fbApp); }
const COLLS = ['ingredients','recipes','orders','customers','fairs','movements','fixedCosts'];
// O stock NÃO é gravado: é sempre calculado a partir dos movimentos (cada um é um documento próprio),
// para que dois dispositivos nunca escrevam por cima um do outro.
const META_KEYS = ['schema','settings','counters','posFairId','prodDraft'];
let synced = null, pending = 0, unsubs = [], pendingRender = false, renderT = null;
function metaOf(s){ const o={}; for (const k of META_KEYS) if (s[k]!==undefined) o[k]=s[k]; return JSON.stringify(o); }
function snap(s){ const out={meta:metaOf(s)}; for (const c of COLLS){ const m=new Map(); for (const it of s[c]||[]) if (it && it.id) m.set(it.id, JSON.stringify(it)); out[c]=m; } return out; }
function emptySnap(){ const o={meta:''}; for (const c of COLLS) o[c]=new Map(); return o; }
function save(){
  if (!S || !synced) return;
  const now=snap(S); const ops=[];
  for (const c of COLLS){
    for (const [id,js] of now[c]) if (synced[c].get(id)!==js) ops.push({set:true, ref:doc(db,c,id), data:JSON.parse(js)});
    for (const id of synced[c].keys()) if (!now[c].has(id)) ops.push({set:false, ref:doc(db,c,id)});
  }
  if (now.meta!==synced.meta) ops.push({set:true, ref:doc(db,'meta','app'), data:JSON.parse(now.meta)});
  synced=now; if (!ops.length) return;
  for (let i=0;i<ops.length;i+=400){
    const b=writeBatch(db);
    for (const o of ops.slice(i,i+400)) o.set ? b.set(o.ref,o.data) : b.delete(o.ref);
    pending++; syncStatus();
    b.commit().then(()=>{ pending--; storageOk=true; syncStatus(); })
      .catch(e=>{ pending--; storageOk=false; syncStatus(); console.error(e); toast('Erro a guardar na cloud ('+(e.code||e.message)+')', true); });
  }
}
function syncStatus(){
  const t = !navigator.onLine ? 'Sem ligação · guardado no dispositivo' : pending ? 'A sincronizar…' : (storageOk ? 'Sincronizado' : 'Erro de sincronização');
  document.querySelectorAll('.sync').forEach(el=>{ el.textContent=t; el.dataset.state = !navigator.onLine||pending ? 'wait' : storageOk ? 'ok' : 'bad'; });
}
window.addEventListener('online', syncStatus); window.addEventListener('offline', syncStatus);
function scheduleRender(){
  clearTimeout(renderT);
  renderT=setTimeout(()=>{
    const a=document.activeElement;
    if (modal.open || askD.open || (a && a.closest && a.closest('main') && a.matches('input,textarea,select') && ui.view!=='caixa')){ pendingRender=true; return; }
    pendingRender=false; render();
  },150);
}
function flushRender(){ if (pendingRender) scheduleRender(); }
function startSync(){
  const raw={}, got=new Set(), need=COLLS.length+1;
  const fail = e => { console.error(e); if (e.code==='permission-denied'){ toast('Esta conta não tem acesso aos dados.', true); signOut(auth); } else toast('Erro de ligação ao Firebase ('+e.code+')', true); };
  const init = () => {
    if (synced || got.size<need) return;
    const empty = !raw.meta && COLLS.every(c=>!raw[c].length);
    if (empty){ S=seed(); synced=emptySnap(); save(); }
    else { const d=Object.assign({}, raw.meta||{}); for (const c of COLLS) d[c]=raw[c]; S=migrate(d); S.movements.sort((x,y)=>(y.date||'').localeCompare(x.date||'')); synced=snap(S); save(); }
    booted();
  };
  for (const c of COLLS){
    raw[c]=[];
    unsubs.push(onSnapshot(collection(db,c), qs=>{
      if (!synced){ raw[c]=qs.docs.map(d=>d.data()); got.add(c); init(); return; }
      let changed=false;
      for (const x of qs.docChanges()){
        if (x.doc.metadata.hasPendingWrites) continue;
        const id=x.doc.id;
        if (x.type==='removed'){ if (synced[c].has(id)){ S[c]=S[c].filter(i=>i.id!==id); synced[c].delete(id); changed=true; } continue; }
        const data=x.doc.data(); const js=JSON.stringify(data);
        const idx=S[c].findIndex(i=>i.id===id);
        if (idx>=0 && JSON.stringify(S[c][idx])===js) continue;
        if (idx>=0) S[c][idx]=data; else { if (c==='movements') S[c].unshift(data); else S[c].push(data); }
        synced[c].set(id, js); changed=true;
      }
      if (changed){ if (c==='movements') S.movements.sort((x,y)=>(y.date||'').localeCompare(x.date||'')); scheduleRender(); }
    }, fail));
  }
  unsubs.push(onSnapshot(doc(db,'meta','app'), d=>{
    if (!synced){ raw.meta=d.exists()?d.data():null; got.add('meta'); init(); return; }
    if (!d.exists() || d.metadata.hasPendingWrites) return;
    const data=d.data();
    for (const k of META_KEYS) if (data[k]!==undefined) S[k]=data[k];
    S=migrate(S); synced.meta=metaOf(S); applyTheme(); scheduleRender();
  }, fail));
}
function stopSync(){ unsubs.forEach(u=>u()); unsubs=[]; synced=null; S=null; }
function commit(){ save(); render(); }

/* ===================== Utilitários ===================== */
function uid(){ return Math.random().toString(36).slice(2,9) + Date.now().toString(36).slice(-4); }
function today(){ const d=new Date(); d.setMinutes(d.getMinutes()-d.getTimezoneOffset()); return d.toISOString().slice(0,10); }
function nowISO(){ return new Date().toISOString(); }
function esc(s){ return String(s ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function n(v){ const x = parseFloat(String(v ?? '').replace(',', '.')); return isFinite(x) ? x : 0; }
function eur(v){ return (isFinite(v)?v:0).toLocaleString('pt-PT',{style:'currency',currency:'EUR'}); }
function fmtN(v,d=2){ return (isFinite(v)?v:0).toLocaleString('pt-PT',{minimumFractionDigits:0,maximumFractionDigits:d}); }
function pct(v){ return isFinite(v) ? fmtN(v*100,0)+'%' : '—'; }
function fmtDate(s){ if(!s) return '—'; const d = new Date(s.length===10 ? s+'T12:00:00' : s); return d.toLocaleDateString('pt-PT',{day:'2-digit',month:'short',year:'numeric'}); }
function fmtDT(s){ const d=new Date(s); return d.toLocaleDateString('pt-PT',{day:'2-digit',month:'short'})+' '+d.toLocaleTimeString('pt-PT',{hour:'2-digit',minute:'2-digit'}); }
function fmtTime(s){ return new Date(s).toLocaleTimeString('pt-PT',{hour:'2-digit',minute:'2-digit'}); }
function monthLabel(m){ const [y,mo]=m.split('-').map(Number); const s=new Date(y,mo-1,1).toLocaleDateString('pt-PT',{month:'long',year:'numeric'}); return s.charAt(0).toUpperCase()+s.slice(1); }
function shiftMonth(m,d){ const [y,mo]=m.split('-').map(Number); const t=new Date(y,mo-1+d,1); return t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0'); }
let toastT;
function toast(msg, bad){ const t=document.getElementById('toast'); t.textContent=msg; t.className='on'+(bad?' bad':''); clearTimeout(toastT); toastT=setTimeout(()=>t.className='',2600); }

const R = id => S.recipes.find(r=>r.id===id);
const I = id => S.ingredients.find(i=>i.id===id);
const C = id => S.customers.find(c=>c.id===id);
const F = id => S.fairs.find(f=>f.id===id);
const cur = r => r.versions[r.versions.length-1];
const activeRecipes = () => S.recipes.filter(r=>r.active);
const boxFlavors = () => S.recipes.filter(r=>r.active && !r.seasonal);
function st(rid){ return S.stock[rid] || (S.stock[rid] = {qty:0}); }
const FRESH_RE=/(\d+) feitas na hora/;
function ledgerStock(){
  const m={};
  for (const v of S.movements){
    if (!v.recipeId || v.type==='compra' || v.type==='ajuste_ing') continue;
    if (v.type==='quebra' && v.fair) continue;            // sobras de feira: já saíram do stock ao carregar a feira
    let q=Number(v.qty)||0;
    if ((v.type==='feira'||v.type==='saida') && !v.freshLogged){ const x=FRESH_RE.exec(v.note||''); if(x) q+=Number(x[1]); } // as feitas na hora não passaram pelo stock
    m[v.recipeId]=(m[v.recipeId]||0)+q;
  }
  return m;
}
function recalcStock(){ const m=ledgerStock(); const out={}; for (const r of S.recipes) out[r.id]={qty:m[r.id]||0}; for (const k in m) if(!out[k]) out[k]={qty:m[k]}; S.stock=out; }
const stq = rid => st(rid).qty;
function mov(o){ S.movements.unshift(Object.assign({id:uid(), date:nowISO()}, o));  }

/* ===================== Unidades & preços ===================== */
const UNIT_OPTS = { g:[['kg',1000],['g',1]], ml:[['L',1000],['ml',1]], un:[['un',1],['dúzia',12]] };
const UNIT_NAME = { g:'gramas (g)', ml:'mililitros (ml)', un:'unidades' };
function fmtQty(q,u){
  q = Number(q)||0;
  if (u==='g') return Math.abs(q)>=1000 ? fmtN(q/1000,2)+' kg' : fmtN(q,1)+' g';
  if (u==='ml') return Math.abs(q)>=1000 ? fmtN(q/1000,2)+' L' : fmtN(q,1)+' ml';
  return fmtN(q,2)+' un';
}
function ppu(ing){ // € por unidade base (g, ml ou un) — usa a última compra
  const p = ing && ing.purchases; if (!p || !p.length) return null;
  const last = p[p.length-1]; return last.qty>0 ? last.price/last.qty : null;
}
function fmtPPU(ing){
  const p = ppu(ing); if (p==null) return '—';
  if (ing.unit==='g') return eur(p*1000)+'/kg';
  if (ing.unit==='ml') return eur(p*1000)+'/L';
  return eur(p)+'/un';
}
function priceTrend(ing){
  const p = ing.purchases||[]; if (p.length<2) return 0;
  const a = p[p.length-2], b = p[p.length-1];
  const pa = a.price/a.qty, pb = b.price/b.qty; if (!pa) return 0;
  return (pb-pa)/pa;
}

/* ===================== Custos ===================== */
function costOf(r, v){
  v = v || cur(r);
  const y = Math.max(n(v.yield)||1, 0.0001);
  let ingr=0, pack=0; const missing=[];
  for (const it of v.items||[]){ const ing=I(it.ingId); if(!ing) continue; const p=ppu(ing); if(p==null){missing.push(ing.name);continue;} ingr += p*n(it.qty); }
  ingr /= y;
  for (const it of v.packaging||[]){ const ing=I(it.ingId); if(!ing) continue; const p=ppu(ing); if(p==null){missing.push(ing.name);continue;} pack += p*n(it.qty); }
  return { ingr, pack, total: ingr+pack, missing };
}
// PVP recomendado = fator × (ingredientes + custos variáveis + mão de obra) + embalagem
// (variáveis e mão de obra são percentagens do custo dos ingredientes; fator por defeito 2)
function pvpParts(c){
  const vp=n(S.settings.varCostPct), lp=n(S.settings.laborPct), f=S.settings.pvpFactor==null?2:n(S.settings.pvpFactor);
  const variable=c.ingr*vp/100, labor=c.ingr*lp/100, sub=c.ingr+variable+labor;
  return { ingr:c.ingr, variable, labor, sub, f, pack:c.pack, vp, lp, pvp:f*sub+c.pack };
}
function matCost(list){ let t=0; for (const m of list||[]){ const ing=I(m.ingId); const p=ing&&ppu(ing); if(p!=null) t+=p*n(m.qty); } return t; }
// Os ingredientes são geridos fora da app (servem também para casa): só contam para o custo, não há stock deles.
function consumeList(){}
function restoreList(list, times){ consumeList(list, -times); }
function consumeIngredients(){}
function consumePackaging(r, qty){ consumeList(cur(r).packaging, qty); }
function feeFor(method, amount){ return amount * (n(S.settings.fees[method])||0) / 100; }

/* ===================== Encomendas ===================== */
function orderCounts(o){
  const m={};
  for (const l of o.lines){
    if (l.type==='cookie') m[l.recipeId]=(m[l.recipeId]||0)+l.qty;
    else if (l.type==='box') for (const rid of l.contents) m[rid]=(m[rid]||0)+l.qty;
  }
  return m;
}
const orderBoxes = o => o.lines.filter(l=>l.type==='box').reduce((s,l)=>s+l.qty,0);
const orderCookies = o => Object.values(orderCounts(o)).reduce((s,x)=>s+x,0);
const orderSubtotal = o => o.lines.reduce((s,l)=>s+l.qty*l.unitPrice,0);
const orderShipCharged = o => o.shipping==='dpd' ? n(o.shippingCharged) : 0;
const orderShipCost = o => o.shipping==='dpd' ? n(o.shippingCost) : 0;
const orderTotal = o => orderSubtotal(o) + orderShipCharged(o);
function orderGoodsCost(o){
  if (o.costSnapshot!=null) return o.costSnapshot;
  const c=orderCounts(o); let t=0;
  for (const rid in c){ const r=R(rid); if(r) t+=costOf(r).total*c[rid]; }
  return t + matCost(S.settings.onlineMaterials) + matCost(S.settings.boxMaterials)*orderBoxes(o);
}
const orderFee = o => (o.paid && o.payMethod) ? feeFor(o.payMethod, orderTotal(o)) : 0;
const orderProfit = o => orderTotal(o) - orderGoodsCost(o) - orderShipCost(o) - orderFee(o);
function reserved(){ // cookies reservadas por encomendas que ainda não saíram do stock
  const m={};
  for (const o of S.orders){ if (o.stockDone || o.status==='cancelada') continue; const c=orderCounts(o); for (const k in c) m[k]=(m[k]||0)+c[k]; }
  return m;
}
async function deductOrder(o){
  const counts = orderCounts(o); const short=[];
  for (const rid in counts){ const av=Math.max(stq(rid),0); if (av<counts[rid]) short.push((R(rid)?.name||'?')+': faltam '+(counts[rid]-av)); }
  if (short.length){
    const ok = await ask('Stock insuficiente', 'Não há cookies em stock que cheguem:<br><b>'+short.map(esc).join('<br>')+'</b><br><br>A diferença é registada como feita na hora.', 'Continuar');
    if (!ok) return false;
  }
  let goods=0;
  for (const rid in counts){
    const r=R(rid); if(!r) continue; const s=st(rid); let need=counts[rid];
    const fs=Math.min(Math.max(s.qty,0),need); s.qty-=fs; need-=fs;
    if (need>0) consumeIngredients(r,need);
    consumePackaging(r,counts[rid]);
    goods += costOf(r).total*counts[rid];
    if (need>0) mov({type:'producao', recipeId:rid, qty:need, note:'Feitas na hora · encomenda #'+o.number});
    mov({type:'saida', recipeId:rid, qty:-counts[rid], freshLogged:true, note:'Encomenda #'+o.number+(need>0?' · '+need+' feitas na hora':'')});
  }
  const bx=orderBoxes(o);
  goods += matCost(S.settings.onlineMaterials) + matCost(S.settings.boxMaterials)*bx;
  consumeList(S.settings.onlineMaterials,1); consumeList(S.settings.boxMaterials,bx);
  o.costSnapshot=goods; o.stockDone=true; o.stockDate=nowISO();
  return true;
}

/* ===================== Feiras ===================== */
const fairFixed = f => FAIR_COSTS.reduce((s,[k])=>s+n(f.costs[k]),0);
const fairLoadedQty = f => Object.values(f.loaded||{}).reduce((s,x)=>s+x,0);
const fairLoadedCost = f => Object.keys(f.loaded||{}).reduce((s,rid)=>s+(f.loaded[rid]||0)*(f.unitCost[rid]||0),0);
function fairSoldMap(f){
  const m={};
  for (const s of f.sales) for (const it of s.items){
    if (it.kind==='cookie') m[it.rid]=(m[it.rid]||0)+it.qty;
    else for (const rid of it.contents) m[rid]=(m[rid]||0)+it.qty;
  }
  return m;
}
const fairRevenue = f => f.sales.reduce((s,x)=>s+x.total,0);
const fairFees = f => f.sales.reduce((s,x)=>s+feeFor(x.method,x.total),0);
const fairBoxMat = f => f.sales.reduce((s,x)=>s+x.items.filter(i=>i.kind==='box').reduce((a,i)=>a+i.qty,0),0) * matCost(S.settings.boxMaterials);
function fairPlanCost(f){ let c=0; for (const rid in f.plan){ const r=R(rid); if(r) c+=(f.plan[rid]||0)*costOf(r).total; } return c; }
function fairPlanRevenue(f){ let c=0; for (const rid in f.plan){ const r=R(rid); if(r) c+=(f.plan[rid]||0)*n(r.price); } return c; }
function fairTarget(f){ return fairFixed(f) + (f.status==='plano' ? fairPlanCost(f) : fairLoadedCost(f)); }
function fairNet(f){ return fairRevenue(f) - fairFees(f) - fairBoxMat(f); }


/* ===================== Ícones & navegação ===================== */
const ICON = {
  inicio:'<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  encomendas:'<path d="M3 7l9-4 9 4v10l-9 4-9-4z"/><path d="M3 7l9 4 9-4M12 11v10"/>',
  feiras:'<path d="M3 10l2.5-6h13L21 10"/><path d="M3 10c0 2 3.6 2 3.6 0 0 2 3.6 2 3.6 0 0 2 3.6 2 3.6 0 0 2 3.6 2 3.6 0 0 2 3.6 2 3.6 0"/><path d="M5 12.5V21h14v-8.5"/>',
  stock:'<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 17.5l9 5 9-5"/>',
  receitas:'<path d="M4 5a1 1 0 0 1 1-1h6v16H5a1 1 0 0 1-1-1z"/><path d="M20 5a1 1 0 0 0-1-1h-6v16h6a1 1 0 0 0 1-1z"/>',
  ingredientes:'<path d="M8 3h8v3H8z"/><path d="M7 6h10l1 3v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9z"/><path d="M6 12.5h12"/>',
  clientes:'<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6"/><path d="M16 4.3a4 4 0 0 1 0 7.4M22 21c0-3-1.6-5-4-5.6"/>',
  producao:'<path d="M4 9h16v11H4z"/><path d="M4 13h16"/><circle cx="8" cy="16.5" r="1"/><path d="M8 6c0-1.5 1.5-1.5 1.5-3M12 6c0-1.5 1.5-1.5 1.5-3"/>',
  estatisticas:'<path d="M3 20h18"/><path d="M6 20v-7M11 20V5M16 20v-10M21 20v-4"/>',
  mais:'<circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/>',
  definicoes:'<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>'
};
const NAV = [['inicio','Início'],['encomendas','Encomendas'],['feiras','Feiras'],['producao','Produção'],['stock','Stock'],['receitas','Receitas'],['ingredientes','Ingredientes'],['clientes','Clientes'],['estatisticas','Estatísticas'],['definicoes','Definições']];
const svg = k => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+ICON[k]+'</svg>';
const MNAV_MAIN = ['inicio','encomendas','feiras','producao'];
function renderNav(){
  const link = ([k,l],extra) => '<a href="#'+k+'"'+(ui.view===k?' aria-current="page"':'')+(extra||'')+'>'+svg(k)+'<span>'+l+'</span></a>';
  document.getElementById('nav').innerHTML = NAV.map(x=>link(x)).join('');
  // no telemóvel: 4 secções principais + "Mais" com as restantes
  const inMore = !MNAV_MAIN.includes(ui.view) && ui.view!=='caixa';
  document.getElementById('mnav').innerHTML = NAV.filter(([k])=>MNAV_MAIN.includes(k)).map(x=>link(x)).join('')+
    '<a href="#" data-act="moreNav"'+(inMore?' aria-current="page"':'')+'>'+svg('mais')+'<span>'+(inMore?(NAV.find(x=>x[0]===ui.view)||['','Mais'])[1]:'Mais')+'</span></a>';
}
function moreNav(){
  openModal('Mais', '<div class="morenav">'+NAV.filter(([k])=>!MNAV_MAIN.includes(k)).map(([k,l])=>'<a href="#'+k+'" data-act="closeModal"'+(ui.view===k?' aria-current="page"':'')+'>'+svg(k)+'<span>'+l+'</span></a>').join('')+'</div>', {noFooter:true, narrow:true, noFocus:true});
}

/* ===================== Modais ===================== */
const modal = document.getElementById('modal');
let modalSave = null;
function openModal(title, body, opts={}){
  modal.className = opts.narrow ? 'narrow' : '';
  modal.innerHTML = '<div class="mwrap"><div class="mh"><h2>'+esc(title)+'</h2><button class="btn ghost sm" data-act="closeModal" aria-label="Fechar">✕</button></div>'+
    '<div class="mb">'+body+'</div>'+
    (opts.noFooter ? '' : '<div class="mf">'+(opts.left||'')+'<button class="btn" data-act="closeModal">Cancelar</button><button class="btn pri" data-act="modalSave">'+esc(opts.saveLabel||'Guardar')+'</button></div>')+'</div>';
  modalSave = opts.onSave || null;
  if (!modal.open) modal.showModal();
  if (opts.onMount) opts.onMount(modal.firstElementChild); // listeners vivem no wrapper, que é recriado a cada modal
  const first = modal.querySelector('.mb input:not([type=checkbox]),.mb select'); if (first && !opts.noFocus) first.focus();
}
function closeModal(){ if (modal.open) modal.close(); modalSave=null; flushRender(); }
const askD = document.getElementById('ask');
function ask(title, html, okLabel='Confirmar', danger){
  return new Promise(res=>{
    askD.innerHTML = '<div class="mh"><h2>'+esc(title)+'</h2></div><div class="mb">'+html+'</div><div class="mf"><button class="btn" data-a="no">Cancelar</button><button class="btn '+(danger?'pri':'pri')+'" data-a="yes">'+esc(okLabel)+'</button></div>';
    const done = v => { askD.close(); res(v); flushRender(); };
    askD.querySelector('[data-a=no]').onclick = ()=>done(false);
    askD.querySelector('[data-a=yes]').onclick = ()=>done(true);
    askD.oncancel = e => { e.preventDefault(); done(false); };
    askD.showModal(); askD.querySelector('[data-a=yes]').focus();
  });
}
const val = id => { const el=modal.querySelector('#'+id); return el ? el.value : ''; };
const chk = id => { const el=modal.querySelector('#'+id); return el ? el.checked : false; };
function opt(list, sel){ return list.map(([v,l])=>'<option value="'+esc(v)+'"'+(v===sel?' selected':'')+'>'+esc(l)+'</option>').join(''); }
function stepper(id, v, min=0){ return '<span class="stepper"><button type="button" data-step="-1" data-for="'+id+'" aria-label="Menos">−</button><input id="'+id+'" inputmode="numeric" value="'+(v||0)+'" data-min="'+min+'"><button type="button" data-step="1" data-for="'+id+'" aria-label="Mais">+</button></span>'; }
modal.addEventListener('click', e=>{
  const b = e.target.closest('[data-step]'); if (!b) return;
  const inp = modal.querySelector('#'+CSS.escape(b.dataset.for));
  inp.value = Math.max(n(inp.dataset.min), Math.round(n(inp.value)+n(b.dataset.step)));
  inp.dispatchEvent(new Event('input',{bubbles:true}));
});

/* ===================== Início ===================== */
function vInicio(){
  const t=today(); const m=t.slice(0,7);
  const k = rangeStats(m+'-01', monthEnd(m));
  const upcoming = S.orders.filter(o=>!['entregue','cancelada'].includes(o.status)).sort((a,b)=>(a.deliveryDate||'9999').localeCompare(b.deliveryDate||'9999')).slice(0,8);
  const noPrice = activeRecipes().filter(r=>!(n(r.price)>0));
  const noCost = activeRecipes().filter(r=>!(cur(r).items||[]).length);
  const unpaid = S.orders.filter(o=>!o.paid && o.status!=='cancelada');
  const open = S.orders.filter(o=>!['entregue','cancelada'].includes(o.status));
  const alerts = [];
  if (!storageOk) alerts.push('<div class="li"><span class="dot" style="background:var(--bad)"></span><div class="grow"><div class="t">Há alterações que não chegaram à cloud</div><div class="small muted">Verifica a ligação e, por precaução, exporta um backup em Definições.</div></div></div>');
  if (noPrice.length) alerts.push('<div class="li"><span class="dot" style="background:var(--warn)"></span><div class="grow"><div class="t">'+noPrice.length+' sabor(es) sem preço de venda</div><div class="small muted">'+noPrice.map(r=>esc(r.name)).join(', ')+'</div></div><a class="btn sm" href="#receitas">Definir</a></div>');
  if (noCost.length) alerts.push('<div class="li"><span class="dot" style="background:var(--warn)"></span><div class="grow"><div class="t">'+noCost.length+' receita(s) por preencher</div><div class="small muted">Sem ingredientes não há custo nem margem.</div></div><a class="btn sm" href="#receitas">Abrir</a></div>');
  const res=reserved(); const toMake=Object.entries(res).filter(([rid,q])=>q>stq(rid));
  if (toMake.length) alerts.push('<div class="li"><span class="dot" style="background:var(--warn)"></span><div class="grow"><div class="t">Falta produzir para encomendas</div><div class="small muted">'+toMake.map(([rid,q])=>esc(R(rid)?.name||'?')+' · '+(q-stq(rid))).join(', ')+'</div></div><button class="btn sm" data-act="prodFill" data-go="1">Planear</button></div>');
  for (const r of lowMargin()) alerts.push('<div class="li"><span class="dot" style="background:var(--bad)"></span><div class="grow"><div class="t">Margem baixa no '+esc(r.name)+'</div><div class="small muted">'+pct((n(r.price)-costOf(r).total)/n(r.price))+' (o teu limite é '+n(S.settings.marginAlert)+'%) · custo '+eur(costOf(r).total)+' por cookie</div></div><a class="btn sm" href="#estatisticas" data-act="statsTab" data-k="custos">Ver</a></div>');
  if (unpaid.length) alerts.push('<div class="li"><span class="dot"></span><div class="grow"><div class="t">'+unpaid.length+' encomenda(s) por pagar</div><div class="small muted">'+eur(unpaid.reduce((s,o)=>s+orderTotal(o),0))+' a receber</div></div><a class="btn sm" href="#encomendas" data-act="filterUnpaid">Ver</a></div>');
  const kpi=(l,v,sub,cls)=>'<div class="kpi"><span>'+l+'</span><b class="num'+(cls?' '+cls:'')+'">'+v+'</b>'+(sub?'<small>'+sub+'</small>':'')+'</div>';
  return '<div class="head"><div><h1>Início</h1><p>'+monthLabel(m)+': o que está para sair e o que precisa de atenção.</p></div>'+
    '<div class="row"><button class="btn pri" data-act="newOrder">Nova encomenda</button><a class="btn" href="#producao">Produção</a></div></div>'+
    '<div class="kpis">'+kpi('Faturado este mês',eur(k.revenue),n(S.settings.goalRevenue)?pct(k.revenue/n(S.settings.goalRevenue))+' da meta de '+eur(n(S.settings.goalRevenue)):k.tx+' vendas')+kpi('Lucro líquido',eur(k.net),k.revenue?'margem '+pct(k.net/k.revenue):'',k.net<0?'neg':'')+
      kpi('Encomendas em aberto',open.length,open.reduce((s,o)=>s+orderCookies(o),0)+' cookies')+kpi('A receber',eur(unpaid.reduce((s,o)=>s+orderTotal(o),0)),unpaid.length+' por pagar')+'</div>'+
    '<div class="row" style="justify-content:flex-end;margin:-6px 0 16px"><a class="btn sm ghost" href="#estatisticas">Ver estatísticas</a></div>'+
    '<div class="grid g2" style="align-items:start">'+
      '<div class="panel"><div class="row between"><h2>Próximas entregas</h2><a class="btn sm ghost" href="#encomendas">Todas</a></div>'+
        (upcoming.length ? '<div class="list">'+upcoming.map(orderLi).join('')+'</div>' : '<div class="empty"><b>Sem encomendas em aberto</b>Quando chegar um pedido pelo Instagram ou WhatsApp, regista-o aqui.</div>')+
      '</div>'+
      '<div class="panel"><h2>A precisar de atenção</h2>'+(alerts.length?'<div class="list">'+alerts.join('')+'</div>':'<div class="empty"><b>Tudo em ordem</b>Sem alertas de stock, preços ou pagamentos.</div>')+'</div>'+
    '</div>';
}
function orderLi(o){
  const c=C(o.customerId); const s=STATUSES.find(x=>x[0]===o.status);
  return '<div class="li" style="cursor:pointer" data-act="editOrder" data-id="'+o.id+'"><div class="grow"><div class="t">#'+o.number+' · '+esc(c?.name||'Sem cliente')+'</div><div class="small muted">'+(o.deliveryDate?fmtDate(o.deliveryDate):'sem data')+' · '+orderCookies(o)+' cookies'+(orderBoxes(o)?' ('+orderBoxes(o)+' caixa'+(orderBoxes(o)>1?'s':'')+')':'')+'</div></div>'+
    '<div style="text-align:right"><div class="num" style="font-weight:600">'+eur(orderTotal(o))+'</div><span class="tag '+(s?.[2]||'')+'">'+s?.[1]+'</span>'+(o.paid?'':' <span class="tag bad">Por pagar</span>')+'</div></div>';
}

/* ===================== Ingredientes ===================== */
function lastPurchase(i){ // compra mais recente por data (em empate, a última registada)
  let best=null; for (const p of i.purchases||[]) if (!best || (p.date||'')>=(best.date||'')) best=p; return best;
}
const ING_SORT = {
  name:  i=>i.name.toLocaleLowerCase('pt'),
  kind:  i=>i.kind==='embalagem'?1:0,
  price: i=>{ const p=ppu(i); return p==null?null:(i.unit==='un'?p:p*1000); },   // €/kg, €/L ou €/un, como aparece na tabela
  store: i=>{ const l=lastPurchase(i); return l&&l.store?l.store.toLocaleLowerCase('pt'):null; },
  date:  i=>{ const l=lastPurchase(i); return l?l.date||null:null; }
};
function vIngredientes(){
  const q = ui.ingQ.toLowerCase();
  const so = ui.ingSort || (ui.ingSort={k:'name',dir:1});
  const key = ING_SORT[so.k] || ING_SORT.name;
  const list = S.ingredients.filter(i=>(ui.ingKind==='todos'||i.kind===ui.ingKind) && i.name.toLowerCase().includes(q)).sort((a,b)=>{
    const A=key(a), B=key(b);
    if (A==null && B==null) return a.name.localeCompare(b.name,'pt');
    if (A==null) return 1; if (B==null) return -1;          // sem valor fica sempre no fim
    const c = typeof A==='number' ? A-B : String(A).localeCompare(String(B),'pt');
    return (c||a.name.localeCompare(b.name,'pt')) * (c?so.dir:1);
  });
  const th=(k,l,cls)=>'<th'+(cls?' class="'+cls+'"':'')+' aria-sort="'+(so.k===k?(so.dir>0?'ascending':'descending'):'none')+'"><button class="thsort'+(so.k===k?' on':'')+'" data-act="ingSort" data-k="'+k+'">'+l+'<span aria-hidden="true">'+(so.k===k?(so.dir>0?' ▲':' ▼'):' ↕')+'</span></button></th>';
  const sortLabels={name:'nome',kind:'tipo',price:'preço',store:'loja',date:'data'};
  return '<div class="head"><div><h1>Ingredientes</h1><p>Regista os preços como vêm no talão. O preço por kg, litro ou unidade é calculado sozinho e o histórico fica guardado. Servem só para calcular custos; as quantidades em casa ficam contigo.</p></div>'+
    '<div class="row"><button class="btn pri" data-act="newIng">Novo ingrediente</button></div></div>'+
    '<div class="panel"><div class="row between" style="margin-bottom:12px">'+
      '<div class="row"><input class="search" type="search" placeholder="Procurar" value="'+esc(ui.ingQ)+'" data-input="ingQ" aria-label="Procurar ingredientes">'+
      '<div class="seg">'+[['todos','Todos'],['ingrediente','Ingredientes'],['embalagem','Embalagem']].map(([k,l])=>'<button data-act="ingKind" data-k="'+k+'" aria-pressed="'+(ui.ingKind===k)+'">'+l+'</button>').join('')+'</div></div>'+
      '<span class="small muted">'+S.ingredients.length+' registados · ordenado por '+sortLabels[so.k]+(so.dir>0?'':' (inverso)')+'</span></div>'+
    (list.length ? '<div class="tw"><table><thead><tr>'+th('name','Nome')+th('kind','Tipo')+th('price','Preço atual','r')+th('store','Loja')+th('date','Última compra')+'<th></th></tr></thead><tbody>'+
      list.map(i=>{ const last=lastPurchase(i); const tr=priceTrend(i);
        return '<tr><td><b>'+esc(i.name)+'</b></td><td><span class="tag">'+(i.kind==='embalagem'?'Embalagem':'Ingrediente')+'</span></td>'+
        '<td class="r num">'+fmtPPU(i)+(tr? ' <span class="tag '+(tr>0?'bad':'ok')+'">'+(tr>0?'+':'')+pct(tr)+'</span>':'')+'</td>'+
        '<td>'+(last&&last.store?esc(last.store):'<span class="muted">—</span>')+'</td>'+
        '<td class="small muted" style="white-space:nowrap">'+(last?fmtDate(last.date):'—')+'</td>'+
        '<td class="r" style="white-space:nowrap"><button class="btn sm yel" data-act="purchase" data-id="'+i.id+'">Novo preço</button> <button class="btn sm ghost" data-act="editIng" data-id="'+i.id+'">Editar</button></td></tr>'; }).join('')+
      '</tbody></table></div>'+(so.k==='price'?'<p class="small muted" style="margin:10px 0 0">Os preços são comparados tal como aparecem (€/kg, €/L ou €/un), por isso ingredientes em unidades diferentes não são diretamente comparáveis.</p>':'')
    : '<div class="empty"><b>'+(S.ingredients.length?'Nada encontrado':'Ainda sem ingredientes')+'</b>'+(S.ingredients.length?'Experimenta outra pesquisa.':'Começa pela farinha, manteiga, açúcar, ovos e chocolates. Inclui também embalagens como sacos, autocolantes e caixas.')+'</div>')+
    '</div>';
}
function ingModal(ing){
  const isNew = !ing; ing = ing || {name:'',kind:'ingrediente',unit:'g'};
  const body = '<div class="fields">'+
    '<label class="f">Nome<input id="i_name" value="'+esc(ing.name)+'" placeholder="Ex.: Manteiga sem sal"></label>'+
    '<label class="f">Tipo<select id="i_kind">'+opt([['ingrediente','Ingrediente'],['embalagem','Embalagem / material']],ing.kind)+'</select></label>'+
    '<label class="f">Medido em<select id="i_unit"'+(isNew?'':' disabled')+'>'+opt(Object.entries(UNIT_NAME),ing.unit)+'</select></label>'+
    '</div>'+
    (isNew ? '<p class="small muted" style="margin-top:14px">Depois de criar, regista o preço do talão.</p>' : '')+
    (!isNew && (ing.purchases||[]).length ? '<hr class="sep"><h3 style="margin-bottom:8px">Histórico de preços</h3><div class="tw"><table><thead><tr><th>Data</th><th>Loja</th><th class="r">Quantidade</th><th class="r">Pago</th><th class="r">Preço unit.</th><th></th></tr></thead><tbody>'+
      ing.purchases.slice().reverse().map(p=>'<tr><td>'+fmtDate(p.date)+'</td><td>'+esc(p.store||'—')+'</td><td class="r num">'+fmtQty(p.qty,ing.unit)+'</td><td class="r num">'+eur(p.price)+'</td><td class="r num">'+(ing.unit==='un'?eur(p.price/p.qty)+'/un':eur(p.price/p.qty*1000)+(ing.unit==='g'?'/kg':'/L'))+'</td><td class="r"><button class="btn sm ghost danger" data-act="delPurchase" data-ing="'+ing.id+'" data-id="'+p.id+'" aria-label="Apagar compra">✕</button></td></tr>').join('')+
      '</tbody></table></div>' : '');
  openModal(isNew?'Novo ingrediente':ing.name, body, {
    left: isNew?'':'<button class="btn ghost danger left" data-act="delIng" data-id="'+ing.id+'">Apagar</button>',
    onSave(){
      const name=val('i_name').trim(); if(!name){ toast('Dá um nome ao ingrediente.',true); return; }
      if (isNew){ const o={id:uid(),name,kind:val('i_kind'),unit:val('i_unit'),purchases:[]}; S.ingredients.push(o); closeModal(); commit(); purchaseModal(o); return; }
      ing.name=name; ing.kind=val('i_kind');
      closeModal(); commit(); toast('Ingrediente guardado');
    }
  });
}
function purchaseModal(ing){
  const units = UNIT_OPTS[ing.unit];
  const last = (ing.purchases||[]).slice(-1)[0];
  const body = '<p class="muted" style="margin-top:0">Escreve o que está no talão. Serve para atualizar o preço; não há stock de ingredientes.</p><div class="fields">'+
    '<label class="f">Data<input id="p_date" type="date" value="'+today()+'"></label>'+
    '<label class="f">Loja<input id="p_store" value="'+esc(last?.store||'')+'" placeholder="Ex.: Makro" list="stores"></label>'+
    '<label class="f">Embalagem de<span class="row" style="flex-wrap:nowrap"><input id="p_qty" inputmode="decimal" placeholder="1"><select id="p_u" style="width:96px">'+units.map(([l,f])=>'<option value="'+f+'">'+l+'</option>').join('')+'</select></span></label>'+
    '<label class="f">Nº de embalagens<input id="p_packs" inputmode="numeric" value="1"></label>'+
    '<label class="f">Preço por embalagem (€)<input id="p_price" inputmode="decimal" placeholder="0,00"></label>'+
    '</div>'+
    '<p class="small" id="p_prev" style="margin-bottom:0"></p>'+
    '<datalist id="stores">'+[...new Set(S.ingredients.flatMap(i=>(i.purchases||[]).map(p=>p.store)).filter(Boolean))].map(s=>'<option value="'+esc(s)+'">').join('')+'</datalist>';
  openModal('Novo preço · '+ing.name, body, {
    saveLabel:'Guardar preço',
    onMount(m){ const up=()=>{ const q=n(val('p_qty'))*n(val('p_u')); const pr=n(val('p_price')); const el=m.querySelector('#p_prev'); if(q>0&&pr>0){ const p=pr/q; el.innerHTML='Fica a <b>'+(ing.unit==='un'?eur(p)+'/un':eur(p*1000)+(ing.unit==='g'?'/kg':'/L'))+'</b>'+(ppu(ing)!=null?' · antes '+fmtPPU(ing):''); } else el.textContent=''; }; m.addEventListener('input',up); m.querySelector('#p_qty').focus(); },
    onSave(){
      const qty=n(val('p_qty'))*n(val('p_u')); const price=n(val('p_price')); const packs=Math.max(1,Math.round(n(val('p_packs'))||1));
      if(!(qty>0) || !(price>0)){ toast('Indica a quantidade e o preço.',true); return; }
      ing.purchases = ing.purchases||[];
      ing.purchases.push({id:uid(), date:val('p_date')||today(), store:val('p_store').trim(), qty, price, packs});
      closeModal(); commit(); toast('Preço atualizado');
    }
  });
}

/* ===================== Receitas ===================== */
function vReceitas(){
  const list = S.recipes.slice().sort((a,b)=>(b.active-a.active)||a.name.localeCompare(b.name,'pt'));
  return '<div class="head"><div><h1>Receitas</h1><p>Cada sabor tem a sua receita, custo por cookie e preço de venda. Ao mudar ingredientes guarda-se uma nova versão.</p></div>'+
    '<div class="row"><button class="btn pri" data-act="newRecipe">Novo sabor</button></div></div>'+
    '<div class="cards">'+list.map(r=>{
      const c=costOf(r); const price=n(r.price); const mg= price>0 ? (price-c.total)/price : NaN; const v=cur(r);
      return '<button class="rc" style="--c:'+esc(r.color||'#9E243B')+(r.active?'':';opacity:.55')+'" data-act="editRecipe" data-id="'+r.id+'">'+
        '<div class="row between" style="width:100%"><h3>'+esc(r.name)+'</h3><span class="row" style="gap:4px">'+(r.seasonal?'<span class="tag bord">Sazonal</span>':'')+(r.active?'':'<span class="tag">Inativo</span>')+'</span></div>'+
        '<div class="kv num"><span>Custo por cookie</span><b>'+(v.items.length?eur(c.total):'—')+'</b><span>PVP recomendado</span><b>'+(v.items.length?eur(pvpParts(c).pvp):'—')+'</b><span>Preço de venda</span><b>'+(price?eur(price):'<span class="tag warn">definir</span>')+'</b><span>Margem</span><b>'+(isFinite(mg)&&v.items.length?pct(mg):'—')+'</b></div>'+
        '<div class="margin-bar"><i style="width:'+(isFinite(mg)&&v.items.length?Math.max(0,Math.min(1,mg))*100:0)+'%"></i></div>'+
        '<div class="small muted">Versão '+v.v+' · '+(v.items.length? v.items.length+' ingredientes · rende '+fmtN(v.yield)+'' : 'receita por preencher')+(c.missing.length?' · <span style="color:var(--warn)">sem preço: '+esc(c.missing.join(', '))+'</span>':'')+'</div>'+
      '</button>';
    }).join('')+'</div>';
}
function dynRow(kind, it){
  const pool = S.ingredients.filter(i=>kind==='pack' ? i.kind==='embalagem' : i.kind!=='embalagem').sort((a,b)=>a.name.localeCompare(b.name,'pt'));
  const sel = it ? I(it.ingId) : pool[0];
  return '<div class="dyn-row" data-kind="'+kind+'"><select class="d-ing">'+pool.map(i=>'<option value="'+i.id+'" data-u="'+i.unit+'"'+(sel&&sel.id===i.id?' selected':'')+'>'+esc(i.name)+'</option>').join('')+'</select>'+
    '<input class="d-qty" inputmode="decimal" value="'+(it?fmtN(it.qty,3).replace(/\s/g,''):'')+'" placeholder="0" aria-label="Quantidade"><span class="u">'+(sel?sel.unit:'')+'</span>'+
    '<button type="button" class="btn sm ghost danger d-del" aria-label="Remover">✕</button></div>';
}
function recipeModal(r){
  const isNew=!r; r = r || {name:'',code:'',color:'#9E243B',seasonal:false,active:true,price:0,versions:[{v:1,date:today(),yield:1,items:[],packaging:[],notes:''}]};
  const v=cur(r);
  const hasIng = S.ingredients.some(i=>i.kind!=='embalagem'), hasPack = S.ingredients.some(i=>i.kind==='embalagem');
  const body =
    '<div class="fields">'+
      '<label class="f">Nome do sabor<input id="r_name" value="'+esc(r.name)+'"></label>'+
      '<label class="f">Código<input id="r_code" value="'+esc(r.code||'')+'" placeholder="Ex.: NUT"></label>'+
      '<label class="f">Preço de venda (€)<input id="r_price" inputmode="decimal" value="'+(r.price?fmtN(r.price,2).replace(/\s/g,''):'')+'" placeholder="0,00"></label>'+
      '<label class="f">Cor<input id="r_color" type="color" value="'+esc(r.color||'#9E243B')+'" style="padding:3px;height:40px"></label>'+
    '</div>'+
    '<div class="row" style="margin-top:12px;gap:22px"><label class="check"><input type="checkbox" id="r_seasonal"'+(r.seasonal?' checked':'')+'> Sabor sazonal (fica fora da caixa degustação)</label><label class="check"><input type="checkbox" id="r_active"'+(r.active?' checked':'')+'> Ativo</label></div>'+
    '<hr class="sep">'+
    '<div class="row between"><h3>Receita</h3><label class="f" style="flex-direction:row;align-items:center;gap:8px">Esta receita rende<input id="r_yield" inputmode="numeric" value="'+(v.yield||1)+'" style="width:76px">cookies</label></div>'+
    '<p class="small muted" style="margin:6px 0 12px">Põe 1 para escrever as quantidades por cookie, ou o número de cookies de um lote.</p>'+
    (hasIng ? '<div id="r_items">'+(v.items.length?v.items.map(it=>dynRow('ing',it)).join(''):dynRow('ing'))+'</div><button type="button" class="btn sm" data-add="ing">Adicionar ingrediente</button>'
            : '<div class="empty"><b>Ainda não tens ingredientes</b>Cria-os primeiro em Ingredientes.</div>')+
    '<h3 style="margin:18px 0 6px">Embalagem por cookie</h3><p class="small muted" style="margin:0 0 10px">Saco, autocolante, papel… o que cada cookie leva.</p>'+
    (hasPack ? '<div id="r_pack">'+(v.packaging||[]).map(it=>dynRow('pack',it)).join('')+'</div><button type="button" class="btn sm" data-add="pack">Adicionar embalagem</button>'
             : '<p class="small muted">Cria materiais do tipo “Embalagem” em Ingredientes para os usar aqui.</p>')+
    '<label class="f" style="margin-top:14px">Notas<textarea id="r_notes" placeholder="Temperatura, tempo de forno, peso da bola…">'+esc(v.notes||'')+'</textarea></label>'+
    '<div class="panel" style="margin-top:16px;background:var(--panel-2)" id="r_live"></div>'+
    (r.versions.length>1 ? '<hr class="sep"><h3 style="margin-bottom:8px">Versões</h3><div class="list">'+r.versions.slice().reverse().map(x=>{const c=costOf(r,x); return '<div class="li"><div class="grow"><div class="t">Versão '+x.v+(x===v?' · atual':'')+'</div><div class="small muted">desde '+fmtDate(x.date)+' · rende '+fmtN(x.yield)+' · '+x.items.length+' ingredientes</div></div><b class="num">'+eur(c.total)+'</b></div>';}).join('')+'</div>' : '');

  const readRows = (m,sel) => [...m.querySelectorAll(sel+' .dyn-row')].map(row=>({ingId:row.querySelector('.d-ing').value, qty:n(row.querySelector('.d-qty').value)})).filter(x=>x.ingId && x.qty>0);
  openModal(isNew?'Novo sabor':r.name, body, {
    left: isNew?'':'<button class="btn ghost danger left" data-act="delRecipe" data-id="'+r.id+'">Apagar</button>',
    noFocus: !isNew,
    onMount(m){
      const live = () => {
        const tmp = {items:readRows(m,'#r_items'), packaging:readRows(m,'#r_pack'), yield:n(val('r_yield'))||1};
        const c = costOf(r, tmp); const price=n(val('r_price'));
        m.querySelector('#r_live').innerHTML = '<div class="grid g3 num"><div><div class="small muted">Ingredientes / cookie</div><b>'+eur(c.ingr)+'</b></div><div><div class="small muted">Embalagem / cookie</div><b>'+eur(c.pack)+'</b></div><div><div class="small muted">Custo total / cookie</div><b style="font-size:20px;color:var(--bord)">'+eur(c.total)+'</b></div></div>'+
          (price>0 ? '<div class="small" style="margin-top:8px">A '+eur(price)+' ganhas <b>'+eur(price-c.total)+'</b> por cookie (margem '+pct((price-c.total)/price)+'). Para 70% de margem o preço seria '+eur(c.total/0.3)+'.</div>' : '')+
          (c.missing.length ? '<div class="small" style="margin-top:6px;color:var(--warn)">Sem preço registado: '+esc(c.missing.join(', '))+'</div>':'')+
          (()=>{ const P=pvpParts(c); const row=(l,v,cls)=>'<div class="rl'+(cls?' '+cls:'')+'"><span>'+l+'</span><span class="num">'+eur(v)+'</span></div>';
            return '<hr class="sep"><h3 style="margin-bottom:4px">PVP recomendado</h3>'+
              row('Ingredientes',P.ingr,'sub')+row('Custos variáveis ('+fmtN(P.vp,1)+'% dos ingredientes)',P.variable,'sub')+row('Mão de obra ('+fmtN(P.lp,1)+'% dos ingredientes)',P.labor,'sub')+
              row('Subtotal',P.sub)+row('× '+fmtN(P.f,2),P.sub*P.f)+row('+ Embalagem',P.pack,'sub')+
              '<div class="rl tot"><span>PVP recomendado</span><span class="num" style="color:var(--bord)">'+eur(P.pvp)+'</span></div>'+
              (P.pvp>0?'<div class="row between" style="margin-top:6px"><span class="small muted">'+(price>0?'O teu preço está '+(price>=P.pvp?'<b style="color:var(--ok)">'+eur(price-P.pvp)+' acima</b>':'<b style="color:var(--bad)">'+eur(P.pvp-price)+' abaixo</b>')+' do recomendado.':'Ainda não definiste o preço de venda.')+'</span><button type="button" class="btn sm" data-usepvp="'+P.pvp.toFixed(2)+'">Usar como preço</button></div>':'')+
              '<p class="small muted" style="margin:6px 0 0">As percentagens mudam-se em Definições.</p>'; })();
      };
      m.addEventListener('input', live); m.addEventListener('change', e=>{ if(e.target.classList.contains('d-ing')){ e.target.parentNode.querySelector('.u').textContent=e.target.selectedOptions[0]?.dataset.u||''; } live(); });
      m.addEventListener('click', e=>{
        const up=e.target.closest('[data-usepvp]'); if(up){ m.querySelector('#r_price').value=String(up.dataset.usepvp).replace('.',','); live(); return; }
        const add=e.target.closest('[data-add]'); if(add){ const box=m.querySelector(add.dataset.add==='ing'?'#r_items':'#r_pack'); box.insertAdjacentHTML('beforeend',dynRow(add.dataset.add)); box.lastElementChild.querySelector('.d-qty').focus(); live(); }
        const del=e.target.closest('.d-del'); if(del){ del.parentNode.remove(); live(); }
      });
      live();
    },
    onSave(){
      const name=val('r_name').trim(); if(!name){ toast('Dá um nome ao sabor.',true); return; }
      const m=modal; const items=readRows(m,'#r_items'), packaging=readRows(m,'#r_pack'); const y=Math.max(1,Math.round(n(val('r_yield'))||1));
      Object.assign(r,{name, code:val('r_code').trim().toUpperCase(), price:n(val('r_price')), color:val('r_color'), seasonal:chk('r_seasonal'), active:chk('r_active')});
      const changed = JSON.stringify([v.items,v.packaging||[],v.yield]) !== JSON.stringify([items,packaging,y]);
      let msg='Sabor guardado';
      if (isNew){ r.id=uid(); r.createdAt=today(); r.versions=[{v:1,date:today(),yield:y,items,packaging,notes:val('r_notes')}]; S.recipes.push(r); }
      else if (changed && v.items.length){ r.versions.push({v:v.v+1,date:today(),yield:y,items,packaging,notes:val('r_notes')}); msg='Guardado como versão '+(v.v+1); }
      else { Object.assign(v,{yield:y,items,packaging,notes:val('r_notes')}); }
      closeModal(); commit(); toast(msg);
    }
  });
}

/* ===================== Stock ===================== */
const MOV_LABEL = { producao:'Produção', quebra:'Quebra', saida:'Encomenda', feira:'Feira', ajuste:'Ajuste' };
function vStock(){
  const res = reserved();
  const list = activeRecipes().sort((a,b)=>a.name.localeCompare(b.name,'pt'));
  const movs = S.movements.filter(m=>m.recipeId).slice(0,40);
  return '<div class="head"><div><h1>Stock</h1><p>Cookies de cada sabor. A produção soma; as encomendas, as feiras e as quebras tiram. As reservas vêm das encomendas que ainda não saíram.</p></div>'+
    '<div class="row"><a class="btn pri" href="#producao">Produção</a><button class="btn" data-act="breakage">Registar quebra</button></div></div>'+
    '<div class="stk">'+list.map(r=>{ const q=stq(r.id); const rv=res[r.id]||0; const free=q-rv;
      return '<div class="st" style="--c:'+esc(r.color||'#9E243B')+'"><div class="row between"><b style="font-size:17px">'+esc(r.name)+'</b>'+(r.seasonal?'<span class="tag bord">Sazonal</span>':'')+'</div>'+
      '<div class="nums num"><div><b>'+q+'</b><span>em stock</span></div><div><b style="color:'+(rv?'var(--warn)':'inherit')+'">'+rv+'</b><span>reservadas</span></div></div>'+
      '<div class="small '+(free<0?'':'muted')+'" style="'+(free<0?'color:var(--bad);font-weight:600':'')+'">'+(free<0?'Faltam '+(-free)+' para as reservas':free+' livres')+'</div>'+
      '<div class="row" style="margin-top:10px;gap:6px"><button class="btn sm" data-act="goProduce" data-id="'+r.id+'">Produzir</button><button class="btn sm ghost" data-act="breakage" data-id="'+r.id+'">Quebra</button><button class="btn sm ghost" data-act="adjustStock" data-id="'+r.id+'">Corrigir</button></div></div>';
    }).join('')+'</div>'+
    '<div class="panel" style="margin-top:18px"><h2>Movimentos recentes</h2>'+
    (movs.length ? '<div class="tw"><table><thead><tr><th>Quando</th><th>Tipo</th><th>Sabor</th><th class="r">Qtd.</th><th>Detalhe</th><th class="r">Custo</th></tr></thead><tbody>'+
      movs.map(m=>'<tr><td class="small">'+fmtDT(m.date)+'</td><td><span class="tag'+(m.type==='quebra'?' bad':'')+'">'+(MOV_LABEL[m.type]||m.type)+'</span></td><td>'+esc(R(m.recipeId)?.name||'—')+'</td><td class="r num">'+(m.qty>0?'+':'')+m.qty+'</td><td class="small muted">'+esc(m.note||'')+'</td><td class="r num">'+(m.cost?eur(m.cost):'')+'</td></tr>').join('')+
      '</tbody></table></div>' : '<div class="empty"><b>Sem movimentos</b>Planeia a primeira produção na aba Produção.</div>')+'</div>';
}
function adjustModal(rid){
  const r=R(rid); if(!r) return;
  openModal('Corrigir stock · '+r.name, '<label class="f">Cookies em stock<input id="aj_q" inputmode="numeric" value="'+stq(rid)+'"></label><p class="small muted">Para acertar a contagem. Não desconta ingredientes nem conta como quebra.</p>', { narrow:true, saveLabel:'Guardar',
    onSave(){ const q=Math.round(n(val('aj_q'))); const d=q-stq(rid); if(d){ st(rid).qty=q; mov({type:'ajuste',recipeId:rid,qty:d,note:'Correção manual'}); } closeModal(); commit(); } });
}
function flavorSelect(id, sel, list){ list=list||activeRecipes(); return '<select id="'+id+'">'+list.map(r=>'<option value="'+r.id+'"'+(r.id===sel?' selected':'')+'>'+esc(r.name)+'</option>').join('')+'</select>'; }
function breakModal(rid){
  const body='<div class="fields"><label class="f">Sabor'+flavorSelect('bq_r',rid)+'</label>'+
    '<label class="f">Quantidade<input id="bq_q" inputmode="numeric" value="1"></label><label class="f">Motivo<select id="bq_m">'+BREAK_REASONS.map(x=>'<option>'+x+'</option>').join('')+'</select></label></div>'+
    '<label class="f" style="margin-top:12px">Nota (opcional)<input id="bq_n"></label>';
  openModal('Registar quebra', body, { saveLabel:'Retirar do stock',
    onSave(){ const r=R(val('bq_r')); const q=Math.round(n(val('bq_q'))); if(!r||!(q>0)){toast('Indica a quantidade.',true);return;}
      st(r.id).qty-=q; const cost=costOf(r).ingr*q;
      mov({type:'quebra',recipeId:r.id,qty:-q,reason:val('bq_m'),note:val('bq_m')+(val('bq_n')?' · '+val('bq_n'):''),cost});
      closeModal(); commit(); toast('Quebra registada · '+eur(cost)); }
  });
}

/* ===================== Encomendas ===================== */
function vEncomendas(){
  const t=today(); const f=ui.orderFilter; const q=(ui.orderQ||'').toLowerCase();
  let list = S.orders.slice();
  if (f==='ativas') list=list.filter(o=>!['entregue','cancelada'].includes(o.status));
  if (f==='pagar') list=list.filter(o=>!o.paid && o.status!=='cancelada');
  if (f==='futuras') list=list.filter(o=>!o.stockDone && o.status!=='cancelada' && (o.deliveryDate||'')>t);
  if (q) list=list.filter(o=>(C(o.customerId)?.name||'').toLowerCase().includes(q) || String(o.number)===q);
  list.sort((a,b)=> f==='todas' ? b.number-a.number : (a.deliveryDate||'9999').localeCompare(b.deliveryDate||'9999'));
  const res=reserved(); const resList=Object.entries(res).filter(([,v])=>v>0);
  return '<div class="head"><div><h1>Encomendas</h1><p>Pedidos do Instagram e WhatsApp. A data de entrega serve de pré-reserva: o stock só é descontado quando a encomenda fica pronta.</p></div>'+
    '<div class="row"><button class="btn pri" data-act="newOrder">Nova encomenda</button></div></div>'+
    (resList.length ? '<div class="panel" style="margin-bottom:16px"><h2>Por produzir para encomendas</h2><div class="row" style="gap:8px">'+resList.map(([rid,q])=>{const r=R(rid); const have=stq(rid); const ok=have>=q; return '<span class="tag '+(ok?'':'bad')+'" style="font-size:14px;padding:5px 12px"><span class="swatch" style="background:'+esc(r?.color||'#999')+'"></span>'+esc(r?.name||'?')+' · '+q+(ok?'':' (tens '+have+')')+'</span>';}).join('')+'</div></div>' : '')+
    '<div class="panel"><div class="row between" style="margin-bottom:10px"><div class="seg">'+[['ativas','Em aberto'],['futuras','Pré-reservas'],['pagar','Por pagar'],['todas','Todas']].map(([k,l])=>'<button data-act="orderFilter" data-k="'+k+'" aria-pressed="'+(f===k)+'">'+l+'</button>').join('')+'</div>'+
    '<input class="search" type="search" placeholder="Cliente ou nº" value="'+esc(ui.orderQ||'')+'" data-input="orderQ" aria-label="Procurar encomendas"></div>'+
    (list.length ? '<div class="tw"><table><thead><tr><th>Nº</th><th>Cliente</th><th>Entrega</th><th>Conteúdo</th><th class="r">Total</th><th class="r">Lucro</th><th>Estado</th><th>Pagamento</th></tr></thead><tbody>'+
      list.map(o=>{const c=C(o.customerId); const s=STATUSES.find(x=>x[0]===o.status); const late=o.deliveryDate&&o.deliveryDate<t&&!['entregue','cancelada','enviada'].includes(o.status);
        return '<tr style="cursor:pointer" data-act="editOrder" data-id="'+o.id+'"><td class="num"><b>#'+o.number+'</b></td><td>'+esc(c?.name||'—')+'<div class="small muted">'+(CHANNELS.find(x=>x[0]===o.channel)?.[1]||'')+'</div></td>'+
        '<td>'+(o.deliveryDate?fmtDate(o.deliveryDate):'—')+(late?' <span class="tag bad">atrasada</span>':'')+'<div class="small muted">'+(o.shipping==='dpd'?'DPD':'Levantamento')+'</div></td>'+
        '<td class="small">'+orderSummary(o)+'</td><td class="r num"><b>'+eur(orderTotal(o))+'</b></td><td class="r num">'+eur(orderProfit(o))+'</td>'+
        '<td><span class="tag '+(s?.[2]||'')+'">'+s?.[1]+'</span></td><td>'+(o.paid?'<span class="tag ok">'+(PAY.find(p=>p[0]===o.payMethod)?.[1]||'Pago')+'</span>':'<span class="tag bad">Por pagar</span>')+'</td></tr>';}).join('')+
      '</tbody></table></div>' : '<div class="empty"><b>Sem encomendas aqui</b>'+(S.orders.length?'Muda o filtro para ver as restantes.':'Regista o primeiro pedido com “Nova encomenda”.')+'</div>')+'</div>';
}
function orderSummary(o){
  return o.lines.map(l=> l.type==='box' ? l.qty+'× Caixa degustação' : l.qty+'× '+esc(R(l.recipeId)?.name||'?')).join('<br>');
}
function orderModal(o){
  const isNew=!o;
  const flavors = activeRecipes();
  const bf = boxFlavors();
  o = o || {lines:[], channel:'instagram', shipping:'dpd', shippingCharged:S.settings.shippingCharged, shippingCost:S.settings.shippingCost, status:'pendente', paid:false, payMethod:'mbway', deliveryDate:'', notes:''};
  const q = rid => (o.lines.find(l=>l.type==='cookie'&&l.recipeId===rid)?.qty)||0;
  const boxQ = orderBoxes(o);
  const locked = !!o.stockDone;
  const custs = S.customers.slice().sort((a,b)=>a.name.localeCompare(b.name,'pt'));
  const body =
    '<h3 style="margin-bottom:8px">Cliente</h3>'+
    '<div class="fields"><label class="f">Escolher cliente<select id="o_c"><option value="">— Novo cliente —</option>'+custs.map(c=>'<option value="'+c.id+'"'+(c.id===o.customerId?' selected':'')+'>'+esc(c.name)+(c.phone?' · '+esc(c.phone):c.instagram?' · @'+esc(c.instagram):'')+'</option>').join('')+'</select></label>'+
    '<label class="f">Canal<select id="o_ch">'+opt(CHANNELS,o.channel)+'</select></label></div>'+
    '<div id="o_new" class="fields" style="margin-top:12px">'+custFields({})+'</div>'+
    '<hr class="sep"><div class="row between"><h3>Cookies</h3>'+(locked?'<span class="tag">Já saiu do stock</span>':'')+'</div>'+
    '<div style="margin-top:6px">'+flavors.map(r=>'<div class="flav-row"><span class="swatch" style="background:'+esc(r.color)+'"></span><span class="grow">'+esc(r.name)+(r.seasonal?' <span class="tag bord">Sazonal</span>':'')+'<span class="small muted"> · '+eur(n(r.price))+'</span></span>'+(locked?'<b class="num">'+q(r.id)+'</b>':stepper('oq_'+r.id,q(r.id)))+'</div>').join('')+
    '<div class="flav-row"><span class="swatch" style="background:var(--bord)"></span><span class="grow"><b>Caixa degustação</b><span class="small muted"> · '+eur(n(S.settings.boxPrice))+' · '+bf.length+' sabores</span></span>'+(locked?'<b class="num">'+boxQ+'</b>':stepper('oq_box',boxQ))+'</div></div>'+
    (!n(S.settings.boxPrice)?'<p class="small" style="color:var(--warn)">Define o preço da caixa degustação em Definições.</p>':'')+
    '<hr class="sep"><div class="fields">'+
      '<label class="f">Data de entrega<input id="o_d" type="date" value="'+esc(o.deliveryDate||'')+'"></label>'+
      '<label class="f">Envio<select id="o_s">'+opt([['dpd','DPD'],['levantamento','Levantamento / em mão']],o.shipping)+'</select></label>'+
      '<label class="f">Portes cobrados (€)<input id="o_sc" inputmode="decimal" value="'+fmtN(o.shippingCharged,2).replace(/\s/g,'')+'"></label>'+
      '<label class="f">Custo DPD (€)<input id="o_sk" inputmode="decimal" value="'+fmtN(o.shippingCost,2).replace(/\s/g,'')+'"></label>'+
    '</div><div class="fields" style="margin-top:12px">'+
      '<label class="f">Estado<select id="o_st">'+opt(STATUSES.map(s=>[s[0],s[1]]),o.status)+'</select></label>'+
      '<label class="f">Método de pagamento<select id="o_pm">'+opt(PAY,o.payMethod)+'</select></label>'+
      '<label class="check" style="align-self:end;min-height:40px"><input type="checkbox" id="o_p"'+(o.paid?' checked':'')+'> Já está pago</label>'+
    '</div>'+
    '<label class="f" style="margin-top:12px">Notas<textarea id="o_n" placeholder="Morada alternativa, mensagem, alergias…">'+esc(o.notes||'')+'</textarea></label>'+
    '<div class="panel" style="margin-top:14px;background:var(--panel-2)" id="o_tot"></div>';
  openModal(isNew?'Nova encomenda':'Encomenda #'+o.number, body, {
    saveLabel: isNew?'Criar encomenda':'Guardar',
    noFocus: !isNew,
    left: isNew?'':'<button class="btn ghost danger left" data-act="delOrder" data-id="'+o.id+'">Apagar</button>',
    onMount(m){
      const up=()=>{
        m.querySelector('#o_new').style.display = val('o_c') ? 'none' : '';
        const tmp = readOrder(m,o,flavors,bf,locked);
        const ship = val('o_s')==='dpd';
        m.querySelector('#o_sc').disabled=!ship; m.querySelector('#o_sk').disabled=!ship;
        const tot=orderTotal(tmp), cost=orderGoodsCost(tmp)+orderShipCost(tmp), fee=chk('o_p')?feeFor(val('o_pm'),tot):0;
        m.querySelector('#o_tot').innerHTML='<div class="grid g3 num"><div><div class="small muted">'+orderCookies(tmp)+' cookies</div><b style="font-size:22px;color:var(--bord)">'+eur(tot)+'</b></div><div><div class="small muted">Custos</div><b>'+eur(cost+fee)+'</b></div><div><div class="small muted">Lucro</div><b>'+eur(tot-cost-fee)+'</b></div></div>';
      };
      m.addEventListener('input',up); m.addEventListener('change',up); up();
    },
    async onSave(){
      const m=modal; const tmp=readOrder(m,o,flavors,bf,locked);
      if(!tmp.lines.length){ toast('Adiciona pelo menos uma cookie.',true); return; }
      let cid=val('o_c');
      if(!cid){ const c=readCust(m); if(!c.name){ toast('Escreve o nome do cliente.',true); return; } c.id=uid(); c.createdAt=today(); S.customers.push(c); cid=c.id; }
      const prevStatus=o.status;
      Object.assign(o,tmp,{customerId:cid});
      if (o.paid && !o.paidAt) o.paidAt=nowISO();
      if (isNew){ S.counters.order=Math.max(S.counters.order||0, ...S.orders.map(x=>x.number||0))+1; o.number=S.counters.order; o.id=uid(); o.createdAt=nowISO(); }
      if (['pronta','enviada','entregue'].includes(o.status) && !o.stockDone){
        if (isNew) S.orders.push(o);
        const ok = await deductOrder(o);
        if (!ok){ o.status=prevStatus||'pendente'; if(isNew){ commit(); closeModal(); toast('Encomenda criada sem sair do stock'); } return; }
        closeModal(); commit(); toast('Encomenda #'+o.number+' saiu do stock'); return;
      }
      if (o.status==='cancelada' && o.stockDone && prevStatus!=='cancelada'){
        const back = await ask('Devolver ao stock?', 'Esta encomenda já tinha saído do stock. Queres devolver as cookies ao stock?', 'Devolver');
        if (back){ const c=orderCounts(o); for(const rid in c){ st(rid).qty+=c[rid]; mov({type:'ajuste',recipeId:rid,qty:c[rid],note:'Cancelada #'+o.number}); } o.stockDone=false; o.costSnapshot=null; }
      }
      if (isNew) S.orders.push(o);
      closeModal(); commit(); toast(isNew?'Encomenda #'+o.number+' criada':'Encomenda guardada');
    }
  });
  if (!isNew) modal.querySelector('#o_new').style.display='none';
}
function readOrder(m,o,flavors,bf,locked){
  const lines=[];
  if (locked) lines.push(...o.lines);
  else {
    for (const r of flavors){ const q=Math.round(n(m.querySelector('#oq_'+r.id)?.value)); if(q>0) lines.push({type:'cookie',recipeId:r.id,qty:q,unitPrice:n(r.price)}); }
    const bq=Math.round(n(m.querySelector('#oq_box')?.value)); if(bq>0){ const prev=o.lines.find(l=>l.type==='box'); lines.push({type:'box',qty:bq,unitPrice:n(S.settings.boxPrice),contents: prev?prev.contents:bf.map(r=>r.id)}); }
  }
  return { lines, channel:val('o_ch'), deliveryDate:val('o_d'), shipping:val('o_s'), shippingCharged:n(val('o_sc')), shippingCost:n(val('o_sk')), status:val('o_st'), paid:chk('o_p'), payMethod:val('o_pm'), notes:val('o_n'), stockDone:o.stockDone, costSnapshot:o.costSnapshot };
}

/* ===================== Clientes ===================== */
function custFields(c){
  return '<label class="f">Nome<input id="c_name" value="'+esc(c.name||'')+'"></label>'+
    '<label class="f">Telefone<input id="c_phone" type="tel" value="'+esc(c.phone||'')+'"></label>'+
    '<label class="f">Instagram<input id="c_ig" value="'+esc(c.instagram||'')+'" placeholder="sem @"></label>'+
    '<label class="f">Email<input id="c_email" type="email" value="'+esc(c.email||'')+'"></label>'+
    '<label class="f" style="grid-column:1/-1">Morada<input id="c_addr" value="'+esc(c.address||'')+'"></label>'+
    '<label class="f">Código postal<input id="c_zip" value="'+esc(c.zip||'')+'" placeholder="0000-000"></label>'+
    '<label class="f">Localidade<input id="c_city" value="'+esc(c.city||'')+'"></label>'+
    '<label class="f">NIF<input id="c_nif" inputmode="numeric" value="'+esc(c.nif||'')+'"></label>';
}
function readCust(m){ return { name:val('c_name').trim(), phone:val('c_phone').trim(), instagram:val('c_ig').trim().replace(/^@/,''), email:val('c_email').trim(), address:val('c_addr').trim(), zip:val('c_zip').trim(), city:val('c_city').trim(), nif:val('c_nif').trim() }; }
function custStats(c){
  const os=S.orders.filter(o=>o.customerId===c.id && o.status!=='cancelada');
  const fl={}; for(const o of os){ const k=orderCounts(o); for(const r in k) fl[r]=(fl[r]||0)+k[r]; }
  const fav=Object.entries(fl).sort((a,b)=>b[1]-a[1])[0];
  return { n:os.length, spent:os.reduce((s,o)=>s+orderTotal(o),0), last:os.map(o=>o.deliveryDate||o.createdAt).sort().pop(), fav: fav?R(fav[0])?.name:null, orders:os };
}
function vClientes(){
  const q=ui.custQ.toLowerCase();
  const list=S.customers.filter(c=>[c.name,c.phone,c.instagram,c.email,c.city].join(' ').toLowerCase().includes(q)).map(c=>({c,s:custStats(c)})).sort((a,b)=>b.s.spent-a.s.spent);
  const rec=S.customers.filter(c=>custStats(c).n>1).length;
  return '<div class="head"><div><h1>Clientes</h1><p>'+S.customers.length+' clientes · '+rec+' recorrentes. A base cresce sozinha a cada encomenda.</p></div><div class="row"><button class="btn pri" data-act="newCust">Novo cliente</button></div></div>'+
    '<div class="panel"><input class="search" type="search" placeholder="Nome, telefone, Instagram, localidade" value="'+esc(ui.custQ)+'" data-input="custQ" aria-label="Procurar clientes" style="margin-bottom:12px">'+
    (list.length ? '<div class="tw"><table><thead><tr><th>Nome</th><th>Contacto</th><th>Localidade</th><th class="r">Encomendas</th><th class="r">Total gasto</th><th>Favorito</th><th>Última</th></tr></thead><tbody>'+
      list.map(({c,s})=>'<tr style="cursor:pointer" data-act="editCust" data-id="'+c.id+'"><td><b>'+esc(c.name)+'</b>'+(s.n>1?' <span class="tag ok">recorrente</span>':'')+'</td><td class="small">'+esc(c.phone||'')+(c.instagram?'<div class="muted">@'+esc(c.instagram)+'</div>':'')+'</td><td>'+esc(c.city||'—')+'</td><td class="r num">'+s.n+'</td><td class="r num"><b>'+eur(s.spent)+'</b></td><td>'+esc(s.fav||'—')+'</td><td class="small">'+(s.last?fmtDate(s.last.slice(0,10)):'—')+'</td></tr>').join('')+
      '</tbody></table></div>' : '<div class="empty"><b>'+(S.customers.length?'Ninguém com esse nome':'Ainda sem clientes')+'</b>'+(S.customers.length?'Tenta outra pesquisa.':'Os clientes são criados ao registar encomendas, ou aqui à mão.')+'</div>')+'</div>';
}
function custModal(c){
  const isNew=!c; c=c||{};
  const s=isNew?null:custStats(c);
  const body='<div class="fields">'+custFields(c)+'</div><label class="f" style="margin-top:12px">Notas<textarea id="c_notes" placeholder="Alergias, preferências…">'+esc(c.notes||'')+'</textarea></label>'+
    (s&&s.orders.length?'<hr class="sep"><h3 style="margin-bottom:6px">Histórico · '+eur(s.spent)+'</h3><div class="list">'+s.orders.slice().sort((a,b)=>b.number-a.number).map(orderLi).join('')+'</div>':'');
  openModal(isNew?'Novo cliente':c.name, body, {
    left: isNew?'':'<button class="btn ghost danger left" data-act="delCust" data-id="'+c.id+'">Apagar</button>',
    onSave(){ const d=readCust(modal); if(!d.name){toast('Escreve o nome.',true);return;} d.notes=val('c_notes');
      if(isNew){ d.id=uid(); d.createdAt=today(); S.customers.push(d); } else Object.assign(c,d);
      closeModal(); commit(); toast('Cliente guardado'); }
  });
}

/* ===================== Datas ===================== */
function dstr(d){ return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
function pd(s){ const [y,m,d]=s.split('-').map(Number); return new Date(y,m-1,d||1); }
function addDays(s,k){ const d=pd(s); d.setDate(d.getDate()+k); return dstr(d); }
function daysBetween(a,b){ return Math.round((pd(b)-pd(a))/86400000)+1; }
function monthEnd(m){ const [y,mo]=m.split('-').map(Number); return m+'-'+String(new Date(y,mo,0).getDate()).padStart(2,'0'); }
function fixedInRange(from,to){
  const monthly=S.fixedCosts.reduce((s,x)=>s+n(x.monthly),0); if(!monthly||from>to) return 0;
  let tot=0, m=from.slice(0,7);
  while (m<=to.slice(0,7)){ const ms=m+'-01', me=monthEnd(m); const a=from>ms?from:ms, b=to<me?to:me; tot+=monthly*daysBetween(a,b)/daysBetween(ms,me); m=shiftMonth(m,1); }
  return tot;
}

/* ===================== Produção ===================== */
function prodDraft(){ if(!S.prodDraft) S.prodDraft={qty:{}}; return S.prodDraft; }
function prodFillFromOrders(){
  const d=prodDraft(); const res=reserved(); let any=false;
  for (const rid in res){ const miss=res[rid]-Math.max(stq(rid),0); if(miss>0){ d.qty[rid]=(d.qty[rid]||0)+miss; any=true; } }
  save(); toast(any?'Adicionado o que falta para as encomendas':'As encomendas já estão cobertas pelo stock');
}
function prodNeeds(){
  const d=prodDraft(); const agg={}, packAgg={}; let cost=0, total=0; const per=[];
  for (const r of activeRecipes()){
    const q=d.qty[r.id]||0; if(!(q>0)) continue;
    const v=cur(r); const y=Math.max(n(v.yield)||1,1e-4);
    const items=(v.items||[]).map(it=>({ing:I(it.ingId), need:n(it.qty)*q/y})).filter(x=>x.ing);
    for (const x of items) agg[x.ing.id]=(agg[x.ing.id]||0)+x.need;
    for (const it of v.packaging||[]){ const ing=I(it.ingId); if(ing) packAgg[ing.id]=(packAgg[ing.id]||0)+n(it.qty)*q; }
    const c=costOf(r).ingr*q; cost+=c; total+=q;
    per.push({r,q,batches:q/y,yield:y,items,cost:c});
  }
  return {agg,packAgg,cost,total,per};
}
function vProducao(){
  const d=prodDraft(); const res=reserved();
  const list=activeRecipes().sort((a,b)=>a.name.localeCompare(b.name,'pt'));
  const P=prodNeeds();
  const aggRows=Object.entries(P.agg).map(([id,need])=>({ing:I(id),need})).filter(x=>x.ing).sort((a,b)=>a.ing.name.localeCompare(b.ing.name,'pt'));
  return '<div class="head"><div><h1>Produção</h1><p>Diz quantas cookies queres fazer de cada sabor. A app soma os ingredientes de todas as receitas para saberes o que pesar e, ao registar, põe as cookies em stock.</p></div>'+
    '<div class="row"><button class="btn" data-act="prodFill">Preencher com o que falta para encomendas</button>'+(P.total?'<button class="btn yel" data-act="prodPDF">Folha de produção (PDF)</button><button class="btn ghost" data-act="prodClear">Limpar</button>':'')+'</div></div>'+
    '<div class="grid g2" style="align-items:start">'+
      '<div class="panel"><h2>O que vais fazer</h2>'+
        list.map(r=>{ const rv=res[r.id]||0; const noRec=!(cur(r).items||[]).length;
          return '<div class="prow"><span class="swatch" style="background:'+esc(r.color)+'"></span><span style="min-width:0">'+esc(r.name)+
            '<span class="small muted"> · '+stq(r.id)+' em stock'+(rv?', <b style="color:var(--warn)">'+rv+' reservadas</b>':'')+'</span>'+(noRec?'<div class="small" style="color:var(--warn)">Receita por preencher</div>':'')+'</span>'+
            '<input inputmode="numeric" data-pq="'+r.id+'" value="'+(d.qty[r.id]||'')+'" placeholder="0" style="width:78px;text-align:center" aria-label="Quantidade de '+esc(r.name)+'"></div>'; }).join('')+
        '<div class="row between" style="margin-top:14px"><span class="muted">'+P.total+' cookies · custo '+eur(P.cost)+'</span><button class="btn pri" data-act="prodRegister"'+(P.total?'':' disabled')+'>Registar produção</button></div>'+
      '</div>'+
      '<div class="stack">'+
        '<div class="panel"><h2>Ingredientes no total</h2>'+
          (aggRows.length?'<div class="tw"><table><thead><tr><th>Ingrediente</th><th class="r">Precisas</th></tr></thead><tbody>'+
            aggRows.map(x=>{ return '<tr><td>'+esc(x.ing.name)+'</td><td class="r num"><b>'+fmtQty(x.need,x.ing.unit)+'</b></td></tr>';}).join('')+
            '</tbody></table></div>':'<div class="empty"><b>Nada planeado</b>Escreve as quantidades à esquerda para ver a lista de ingredientes.</div>')+
          (Object.keys(P.packAgg).length?'<h3 style="margin:14px 0 4px">Embalagem</h3><div class="tw"><table><tbody>'+Object.entries(P.packAgg).map(([id,q])=>({ing:I(id),q})).filter(x=>x.ing).sort((a,b)=>a.ing.name.localeCompare(b.ing.name,'pt')).map(x=>'<tr><td>'+esc(x.ing.name)+'</td><td class="r num"><b>'+fmtQty(x.q,x.ing.unit)+'</b></td></tr>').join('')+'</tbody></table></div>':'')+'</div>'+
        (P.per.length?'<div class="panel"><h2>Por receita</h2>'+P.per.map(p=>'<details style="border-top:1px solid var(--line);padding:10px 0"><summary style="cursor:pointer;display:flex;justify-content:space-between;gap:10px"><span><span class="swatch" style="background:'+esc(p.r.color)+'"></span><b>'+esc(p.r.name)+'</b> · '+p.q+' cookies</span><span class="small muted">'+(p.yield>1?fmtN(p.batches,2)+' lote'+(p.batches===1?'':'s')+' · ':'')+eur(p.cost)+'</span></summary>'+
          (p.items.length?'<table style="margin-top:6px"><tbody>'+p.items.map(x=>'<tr><td>'+esc(x.ing.name)+'</td><td class="r num"><b>'+fmtQty(x.need,x.ing.unit)+'</b></td></tr>').join('')+'</tbody></table>':'<p class="small muted">Sem ingredientes na receita.</p>')+
          (cur(p.r).notes?'<p class="small muted" style="margin:6px 0 0">'+esc(cur(p.r).notes)+'</p>':'')+'</details>').join('')+'</div>':'')+
      '</div>'+
    '</div>';
}
async function prodRegister(){
  const P=prodNeeds(); if(!P.total) return;
  const ok=await ask('Registar produção?', P.per.map(p=>esc(p.r.name)+' · <b>'+p.q+'</b>').join('<br>')+
    '<p class="small muted">Custo em ingredientes: '+eur(P.cost)+'</p>','Registar');
  if(!ok) return;
  for (const p of P.per){ consumeIngredients(p.r,p.q); st(p.r.id).qty+=p.q; mov({type:'producao',recipeId:p.r.id,qty:p.q,note:'Produção',cost:p.cost}); }
  S.prodDraft={qty:{}};
  commit(); toast(P.total+' cookies adicionadas ao stock');
}


/* ===================== Folha de produção em PDF ===================== */
const JSPDF_URL='https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
let jsPDFP=null;
function loadJsPDF(){
  if (window.jspdf) return Promise.resolve(window.jspdf.jsPDF);
  if (!jsPDFP) jsPDFP=new Promise((res,rej)=>{ const sc=document.createElement('script'); sc.src=JSPDF_URL; sc.onload=()=>res(window.jspdf.jsPDF); sc.onerror=()=>{ jsPDFP=null; rej(new Error('jspdf')); }; document.head.appendChild(sc); });
  return jsPDFP;
}
async function prodPDF(){
  const P=prodNeeds(); if(!P.total) return;
  let JsPDF; try { JsPDF=await loadJsPDF(); } catch(e){ toast('Não foi possível preparar o PDF. Tenta outra vez com ligação à internet.', true); return; }
  const doc=new JsPDF({unit:'mm',format:'a4'});
  const W=210,H=297,M=15, CW=W-2*M;
  const T=x=>String(x??'').replace(/[\u00A0\u202F]/g,' ');
  const BORD=[158,36,59], MUST=[243,208,114], INK=[58,26,20], MUTED=[123,90,76], LINE=[226,201,162], SOFT=[251,243,228];
  const hex=h=>{ const m=/^#?([0-9a-f]{6})$/i.exec(h||''); if(!m) return BORD; const v=parseInt(m[1],16); return [v>>16&255,v>>8&255,v&255]; };
  const now=new Date(); const dstr=now.toLocaleDateString('pt-PT',{day:'2-digit',month:'2-digit',year:'numeric'});
  let y=0;
  const bottom=H-M-8;
  const topSmall=()=>{ doc.setFillColor(...BORD); doc.rect(0,0,W,10,'F'); doc.setFont('helvetica','bold'); doc.setFontSize(9); doc.setTextColor(...MUST); doc.text('Oh My Cookie · Folha de produção',M,6.6); doc.setTextColor(255,243,220); doc.text(dstr,W-M,6.6,{align:'right'}); y=20; };
  const ensure=h=>{ if (y+h>bottom){ doc.addPage(); topSmall(); } };
  const section=(title,sub)=>{ ensure(16); y+=2; doc.setFont('helvetica','bold'); doc.setFontSize(13); doc.setTextColor(...BORD); doc.text(T(title),M,y); if(sub){ doc.setFont('helvetica','normal'); doc.setFontSize(9); doc.setTextColor(...MUTED); doc.text(T(sub),W-M,y,{align:'right'}); } y+=2.5; doc.setDrawColor(...BORD); doc.setLineWidth(0.5); doc.line(M,y,W-M,y); y+=6; };
  const box=(x,yy)=>{ doc.setDrawColor(...MUTED); doc.setLineWidth(0.3); doc.rect(x,yy-3.6,4.2,4.2); };
  const line=()=>{ doc.setDrawColor(...LINE); doc.setLineWidth(0.2); doc.line(M,y+2.2,W-M,y+2.2); };
  // cabeçalho
  doc.setFillColor(...BORD); doc.rect(0,0,W,34,'F');
  doc.setFillColor(...MUST); for (let i=0;i<W/6;i++){ if(i%2===0) doc.rect(i*6,34,6,3,'F'); }
  doc.setFont('helvetica','bold'); doc.setFontSize(24); doc.setTextColor(...MUST); doc.text('Oh My Cookie',M,16);
  doc.setFont('helvetica','normal'); doc.setFontSize(12); doc.setTextColor(255,243,220); doc.text('Folha de produção',M,24);
  doc.setFontSize(10); doc.text(T(dstr),W-M,16,{align:'right'}); doc.text(T(P.total+' cookies · '+P.per.length+' sabores'),W-M,24,{align:'right'});
  y=46;
  // resumo
  doc.setFillColor(...SOFT); doc.setDrawColor(...LINE); doc.roundedRect(M,y-6,CW,14,2,2,'FD');
  doc.setFontSize(10); doc.setTextColor(...MUTED); doc.setFont('helvetica','normal');
  doc.text('Total de cookies',M+5,y-0.5); doc.text('Custo em ingredientes',M+CW/3+5,y-0.5); doc.text('Sabores',M+2*CW/3+5,y-0.5);
  doc.setFont('helvetica','bold'); doc.setFontSize(12); doc.setTextColor(...INK);
  doc.text(String(P.total),M+5,y+5); doc.text(T(eur(P.cost)),M+CW/3+5,y+5); doc.text(String(P.per.length),M+2*CW/3+5,y+5);
  y+=18;
  // 1. cookies
  const per=P.per.slice().sort((a,b)=>a.r.name.localeCompare(b.r.name,'pt'));
  section('Cookies a fazer', 'marca quando estiver feito');
  doc.setFontSize(9); doc.setFont('helvetica','bold'); doc.setTextColor(...MUTED);
  doc.text('Sabor',M+14,y); doc.text('Quantidade',M+110,y,{align:'right'}); doc.text('Lotes',M+150,y,{align:'right'}); y+=6;
  for (const p of per){
    ensure(9); box(M+1,y); doc.setFillColor(...hex(p.r.color)); doc.circle(M+10,y-1.5,1.8,'F');
    doc.setFont('helvetica','bold'); doc.setFontSize(11); doc.setTextColor(...INK); doc.text(T(p.r.name),M+14,y);
    doc.text(String(p.q),M+110,y,{align:'right'});
    doc.setFont('helvetica','normal'); doc.setFontSize(10); doc.setTextColor(...MUTED);
    doc.text(T(p.yield>1?fmtN(p.batches,2)+' de '+fmtN(p.yield,0):'—'),M+150,y,{align:'right'});
    line(); y+=8;
  }
  // 2. ingredientes no total
  const agg=Object.entries(P.agg).map(([id,need])=>({ing:I(id),need})).filter(x=>x.ing).sort((a,b)=>a.ing.name.localeCompare(b.ing.name,'pt'));
  const pk=Object.entries(P.packAgg).map(([id,need])=>({ing:I(id),need})).filter(x=>x.ing).sort((a,b)=>a.ing.name.localeCompare(b.ing.name,'pt'));
  const list=(rows)=>{ // duas colunas para poupar papel
    const half=Math.ceil(rows.length/2), colW=CW/2;
    for (let i=0;i<half;i++){
      ensure(8);
      [rows[i],rows[i+half]].forEach((x,c)=>{ if(!x) return; const x0=M+c*colW;
        box(x0+1,y); doc.setFont('helvetica','normal'); doc.setFontSize(10.5); doc.setTextColor(...INK); doc.text(T(x.ing.name),x0+8,y);
        doc.setFont('helvetica','bold'); doc.text(T(fmtQty(x.need,x.ing.unit)),x0+colW-6,y,{align:'right'}); });
      line(); y+=7.5;
    }
  };
  if (agg.length){ y+=4; section('Ingredientes no total','para compras e pesagem'); list(agg); }
  if (pk.length){ y+=4; section('Embalagem'); list(pk); }
  // 3. por receita
  y+=4; section('Por receita');
  for (const p of per){
    const v=cur(p.r); const notes=(v.notes||'').trim(); const nl=notes?doc.splitTextToSize(T(notes),CW-8):[];
    ensure(14+Math.max(1,p.items.length)*6+nl.length*4.5);
    doc.setFillColor(...SOFT); doc.rect(M,y-5,CW,8,'F'); doc.setFillColor(...hex(p.r.color)); doc.rect(M,y-5,2.2,8,'F');
    doc.setFont('helvetica','bold'); doc.setFontSize(11.5); doc.setTextColor(...INK); doc.text(T(p.r.name+' · '+p.q+' cookies'),M+5,y);
    doc.setFont('helvetica','normal'); doc.setFontSize(9.5); doc.setTextColor(...MUTED);
    doc.text(T((p.yield>1?fmtN(p.batches,2)+(Math.abs(p.batches-1)<1e-9?' lote':' lotes')+' de '+fmtN(p.yield,0)+' · ':'')+'versão '+v.v),W-M-3,y,{align:'right'}); y+=8;
    if (!p.items.length){ doc.setFontSize(10); doc.text('Receita sem ingredientes registados.',M+5,y); y+=6; }
    for (const x of p.items){ ensure(6); box(M+5,y); doc.setFont('helvetica','normal'); doc.setFontSize(10.5); doc.setTextColor(...INK); doc.text(T(x.ing.name),M+12,y); doc.setFont('helvetica','bold'); doc.text(T(fmtQty(x.need,x.ing.unit)),M+110,y,{align:'right'}); y+=6; }
    if (nl.length){ doc.setFont('helvetica','italic'); doc.setFontSize(9.5); doc.setTextColor(...MUTED); doc.text(nl,M+5,y); y+=nl.length*4.5; }
    y+=5;
  }
  // rodapé
  const pages=doc.getNumberOfPages();
  for (let i=1;i<=pages;i++){ doc.setPage(i); doc.setFont('helvetica','normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
    doc.text(T('Gerado em '+dstr+' '+now.toLocaleTimeString('pt-PT',{hour:'2-digit',minute:'2-digit'})),M,H-8); doc.text('Página '+i+' de '+pages,W-M,H-8,{align:'right'}); }
  doc.save('folha-producao-'+today()+'.pdf');
  toast('Folha de produção exportada');
}
/* ===================== Estatísticas (página CFO) ===================== */
const PRESETS=[['30d','30 dias'],['mes','Este mês'],['mesant','Mês passado'],['3m','3 meses'],['ano','Este ano'],['tudo','Tudo']];
const STABS=[['resumo','Resumo'],['sabores','Sabores'],['clientes','Clientes'],['custos','Custos e preços'],['metas','Metas e previsões'],['feiras','Feiras']];
const CH_COL={instagram:'var(--bord)',whatsapp:'#2F7A46',outro:'var(--muted)',feira:'var(--must)'};
const CH_NAME={instagram:'Instagram',whatsapp:'WhatsApp',outro:'Outro',feira:'Feiras'};
function presetRange(p){
  const t=today(); const m=t.slice(0,7);
  if (p==='30d') return [addDays(t,-29),t];
  if (p==='mes') return [m+'-01',monthEnd(m)];
  if (p==='mesant'){ const pm=shiftMonth(m,-1); return [pm+'-01',monthEnd(pm)]; }
  if (p==='3m') return [shiftMonth(m,-2)+'-01',monthEnd(m)];
  if (p==='ano') return [t.slice(0,4)+'-01-01',t];
  const all=[...S.orders.map(o=>orderDate(o)),...S.fairs.map(f=>f.date)].filter(Boolean).sort();
  return [all[0]||m+'-01', (all[all.length-1]||t)>t?all[all.length-1]:t];
}
const orderDate = o => (o.deliveryDate||o.createdAt||'').slice(0,10);
function bucketKey(s,g){ if(g==='dia') return s; if(g==='mes') return s.slice(0,7); const d=pd(s); return addDays(s,-((d.getDay()+6)%7)); }
function bucketKeys(from,to,g){ const out=[]; let k=bucketKey(from,g); while (k<=to && out.length<400){ out.push(k); k = g==='dia'?addDays(k,1): g==='semana'?addDays(k,7): shiftMonth(k,1); } return out; }
function bucketLabel(k,g){ if (g==='mes'){ const s=pd(k+'-01').toLocaleDateString('pt-PT',{month:'short'}); return s.replace('.','')+' '+k.slice(2,4); } return k.slice(8,10)+'/'+k.slice(5,7); }
function firstOrderMap(){ // primeira encomenda de sempre de cada cliente
  const m={}; for (const o of S.orders){ if(o.status==='cancelada'||!o.customerId) continue; const d=orderDate(o); const cur=m[o.customerId]; if(!cur || d<cur.d || (d===cur.d && o.number<cur.n)) m[o.customerId]={d,n:o.number,id:o.id}; } return m;
}

function rangeStats(from,to,g){
  g=g||'mes';
  const inR=s=>s&&s>=from&&s<=to;
  const first=firstOrderMap();
  const k={online:0,shipCharged:0,fair:0,goods:0,ship:0,shipN:0,fees:0,fairCosts:0,fairGoods:0,breaks:0,fixed:fixedInRange(from,to<today()?to:today()),cookies:0,tx:0,orders:0,
    flavors:{},channels:{},pay:{},fairs:[],customers:{},breakReasons:{},buckets:{},fb:{},cities:{},boxRev:0,boxQty:0,hours:{},produced:{},breakQty:{},fairLeft:{},
    newRev:0,retRev:0,newCust:new Set(),retCust:new Set()};
  for (const c of ['instagram','whatsapp','outro','feira']) k.channels[c]={rev:0,n:0,cust:new Set()};
  const B=key=>k.buckets[key]||(k.buckets[key]={online:0,fair:0,profit:0,newRev:0,retRev:0});
  const FB=(key,rid,q)=>{ const b=k.fb[key]||(k.fb[key]={}); b[rid]=(b[rid]||0)+q; };
  const addF=(rid,q,rev,cost)=>{ const f=k.flavors[rid]||(k.flavors[rid]={q:0,rev:0,cost:0}); f.q+=q; f.rev+=rev; f.cost+=cost; };
  const uc=rid=>{ const r=R(rid); return r?costOf(r).total:0; };
  for (const o of S.orders){
    const d=orderDate(o); if(o.status==='cancelada'||!inR(d)) continue;
    const tot=orderTotal(o), bk=bucketKey(d,g);
    k.online+=orderSubtotal(o); k.shipCharged+=orderShipCharged(o); k.goods+=orderGoodsCost(o); k.ship+=orderShipCost(o); k.fees+=orderFee(o); k.tx++; k.orders++;
    if (o.shipping==='dpd') k.shipN++;
    const ch=k.channels[o.channel]||k.channels.outro; ch.rev+=tot; ch.n++; if(o.customerId) ch.cust.add(o.customerId);
    if (o.paid&&o.payMethod) k.pay[o.payMethod]=(k.pay[o.payMethod]||0)+tot;
    if (o.customerId){ const c=k.customers[o.customerId]||(k.customers[o.customerId]={rev:0,n:0}); c.rev+=tot; c.n++;
      const c2=C(o.customerId); const city=(c2&&c2.city||'').trim()||'Sem localidade'; k.cities[city]=(k.cities[city]||0)+tot;
      const isNew = first[o.customerId] && first[o.customerId].id===o.id;
      if (isNew){ k.newRev+=tot; k.newCust.add(o.customerId); B(bk).newRev+=tot; } else { k.retRev+=tot; k.retCust.add(o.customerId); B(bk).retRev+=tot; } }
    for (const l of o.lines){
      if (l.type==='cookie'){ addF(l.recipeId,l.qty,l.qty*l.unitPrice,l.qty*uc(l.recipeId)); FB(bk,l.recipeId,l.qty); }
      else { k.boxRev+=l.qty*l.unitPrice; k.boxQty+=l.qty; const share=l.unitPrice/Math.max(1,l.contents.length); for (const rid of l.contents){ addF(rid,l.qty,l.qty*share,l.qty*uc(rid)); FB(bk,rid,l.qty); } }
    }
    k.cookies+=orderCookies(o);
    const b=B(bk); b.online+=tot; b.profit+=orderProfit(o);
  }
  for (const f of S.fairs){
    if (f.status==='plano'||!inR(f.date)) continue;
    const rev=fairRevenue(f), fees=fairFees(f), fx=fairFixed(f), goods=fairLoadedCost(f)+fairBoxMat(f), bk=bucketKey(f.date,g);
    k.fair+=rev; k.fees+=fees; k.fairCosts+=fx; k.fairGoods+=goods; k.tx+=f.sales.length;
    k.channels.feira.rev+=rev; k.channels.feira.n+=f.sales.length;
    for (const s of f.sales){ k.pay[s.method]=(k.pay[s.method]||0)+s.total; const h=new Date(s.time).getHours(); k.hours[h]=(k.hours[h]||0)+s.total;
      for (const it of s.items){
        if (it.kind==='cookie'){ addF(it.rid,it.qty,it.qty*it.price,it.qty*(f.unitCost[it.rid]||0)); FB(bk,it.rid,it.qty); k.cookies+=it.qty; }
        else { k.boxRev+=it.qty*it.price; k.boxQty+=it.qty; const share=it.price/Math.max(1,it.contents.length); for (const rid of it.contents){ addF(rid,it.qty,it.qty*share,it.qty*(f.unitCost[rid]||0)); FB(bk,rid,it.qty); k.cookies+=it.qty; } }
      }
    }
    const sm=fairSoldMap(f); const sold=Object.values(sm).reduce((a,b)=>a+b,0), loaded=fairLoadedQty(f);
    k.fairs.push({f,rev,profit:rev-fees-fx-goods,sold,loaded,fx});
    const b=B(bk); b.fair+=rev; b.profit+=rev-fees-fx-goods;
  }
  for (const mv of S.movements){
    const d=(mv.date||'').slice(0,10); if(!inR(d)) continue;
    if (mv.type==='producao') k.produced[mv.recipeId]=(k.produced[mv.recipeId]||0)+mv.qty;
    if (mv.type!=='quebra') continue;
    const r=mv.reason||'Outro'; const x=k.breakReasons[r]||(k.breakReasons[r]={q:0,cost:0,fair:!!mv.fair}); x.q+=-mv.qty; x.cost+=n(mv.cost);
    if (mv.fair) k.fairLeft[mv.recipeId]=(k.fairLeft[mv.recipeId]||0)-mv.qty;
    else { k.breaks+=n(mv.cost); k.breakQty[mv.recipeId]=(k.breakQty[mv.recipeId]||0)-mv.qty; }
  }
  k.revenue=k.online+k.shipCharged+k.fair;
  k.costs=k.goods+k.ship+k.fees+k.fairCosts+k.fairGoods+k.breaks+k.fixed;
  k.net=k.revenue-k.costs;
  return k;
}

/* ---------- gráficos ---------- */
function niceStep(x){ if(x<=0) return 1; const p=Math.pow(10,Math.floor(Math.log10(x))); const f=x/p; return (f<=1?1:f<=2?2:f<=5?5:10)*p; }
function axis(min,max,unit){ const step=niceStep((max-min)/4||1); return {min:Math.floor(min/step)*step, max:Math.max(step,Math.ceil(max/step)*step), step, unit}; }
function chartFrame(W,H,pl,pt,ih,ax,fmt){ let out=''; const y=v=>pt+ih*(ax.max-v)/((ax.max-ax.min)||1);
  for (let v=ax.min; v<=ax.max+1e-9; v+=ax.step) out+='<line x1="'+pl+'" x2="'+(W-8)+'" y1="'+y(v)+'" y2="'+y(v)+'" stroke="var(--line)" '+(Math.abs(v)<1e-9?'stroke-width="1.5"':'stroke-dasharray="3 4"')+'/><text x="'+(pl-8)+'" y="'+(y(v)+4)+'" text-anchor="end" font-size="11" fill="var(--muted)">'+fmt(v)+'</text>';
  return {out,y}; }
// barras empilhadas + linha opcional
function barsChart(keys,labels,series,line,fmt,Wd){
  fmt=fmt||(v=>fmtN(v,0)+' €');
  const W=Wd||820,H=250,pl=58,pt=12,pb=30,iw=W-pl-8,ih=H-pt-pb;
  const tot=keys.map((_,i)=>series.reduce((s,x)=>s+(x.values[i]||0),0));
  const lv=line?line.values:[];
  const ax=axis(Math.min(0,...lv),Math.max(1,...tot,...lv));
  const fr=chartFrame(W,H,pl,pt,ih,ax,fmt); const y=fr.y; let out='<svg viewBox="0 0 '+W+' '+H+'" width="100%" role="img" style="display:block;font-family:var(--ui)">'+fr.out;
  const bw=iw/Math.max(1,keys.length), gap=Math.min(6,bw*.25), every=Math.ceil(keys.length/(W<600?6:12));
  keys.forEach((k,i)=>{ let acc=0; const x=pl+i*bw+gap/2, w=Math.max(1,bw-gap);
    out+='<g><title>'+esc(labels[i])+series.map(s=>' · '+esc(s.name)+' '+fmt(s.values[i]||0)).join('')+(line?' · '+esc(line.name)+' '+fmt(lv[i]||0):'')+'</title>';
    for (const s of series){ const v=s.values[i]||0; if(v<=0) continue; out+='<rect x="'+x+'" y="'+y(acc+v)+'" width="'+w+'" height="'+(y(acc)-y(acc+v))+'" fill="'+s.color+'" rx="2"/>'; acc+=v; }
    out+='<rect x="'+(pl+i*bw)+'" y="'+pt+'" width="'+bw+'" height="'+ih+'" fill="transparent"/></g>';
    if (i%every===0) out+='<text x="'+(pl+i*bw+bw/2)+'" y="'+(H-10)+'" text-anchor="middle" font-size="11" fill="var(--muted)">'+esc(labels[i])+'</text>'; });
  if (line){ out+='<polyline points="'+lv.map((v,i)=>(pl+i*bw+bw/2)+','+y(v)).join(' ')+'" fill="none" stroke="'+line.color+'" stroke-width="2.5" stroke-linejoin="round"/>';
    if (keys.length<=40) lv.forEach((v,i)=>{ out+='<circle cx="'+(pl+i*bw+bw/2)+'" cy="'+y(v)+'" r="3" fill="var(--panel)" stroke="'+line.color+'" stroke-width="2"/>'; }); }
  return out+'</svg>';
}
function linesChart(keys,labels,series,fmt){
  fmt=fmt||(v=>fmtN(v,0));
  const W=820,H=250,pl=48,pt=12,pb=30,iw=W-pl-8,ih=H-pt-pb;
  const all=series.flatMap(s=>s.values); const ax=axis(0,Math.max(1,...all));
  const fr=chartFrame(W,H,pl,pt,ih,ax,fmt); const y=fr.y; let out='<svg viewBox="0 0 '+W+' '+H+'" width="100%" role="img" style="display:block;font-family:var(--ui)">'+fr.out;
  const step=keys.length>1?iw/(keys.length-1):0, every=Math.ceil(keys.length/12), X=i=>keys.length>1?pl+i*step:pl+iw/2;
  keys.forEach((k,i)=>{ if(i%every===0) out+='<text x="'+X(i)+'" y="'+(H-10)+'" text-anchor="middle" font-size="11" fill="var(--muted)">'+esc(labels[i])+'</text>'; });
  for (const s of series){ out+='<polyline points="'+s.values.map((v,i)=>X(i)+','+y(v)).join(' ')+'" fill="none" stroke="'+s.color+'" stroke-width="2.2" stroke-linejoin="round"><title>'+esc(s.name)+'</title></polyline>';
    if (keys.length<=24) s.values.forEach((v,i)=>{ out+='<circle cx="'+X(i)+'" cy="'+y(v)+'" r="2.6" fill="'+s.color+'"><title>'+esc(s.name)+' · '+esc(labels[i])+': '+fmt(v)+'</title></circle>'; }); }
  return out+'</svg>';
}
function sparkline(vals,color){
  const W=110,H=28; if(vals.length<2) return ''; const mn=Math.min(...vals), mx=Math.max(...vals), r=(mx-mn)||1;
  return '<svg viewBox="0 0 '+W+' '+H+'" width="'+W+'" height="'+H+'" aria-hidden="true"><polyline points="'+vals.map((v,i)=>(i*(W-4)/(vals.length-1)+2)+','+(H-3-(v-mn)/r*(H-6))).join(' ')+'" fill="none" stroke="'+(color||'var(--bord)')+'" stroke-width="2"/></svg>';
}
function matrixChart(pts){ // x = vendidas, y = margem
  const W=820,H=340,pl=56,pr=30,pt=20,pb=40,iw=W-pl-pr,ih=H-pt-pb;
  if(!pts.length) return '';
  const maxQ=Math.max(1,...pts.map(p=>p.q)); const ys=pts.map(p=>p.m); const spread=Math.max(0.04,(Math.max(...ys)-Math.min(...ys))*0.15); const minM=Math.min(...ys)-spread, maxM=Math.max(...ys)+spread;
  const X=q=>pl+iw*q/maxQ, Y=m=>pt+ih*(maxM-m)/((maxM-minM)||1);
  const med=a=>{ const s=a.slice().sort((x,y)=>x-y); const h=s.length>>1; return s.length%2?s[h]:(s[h-1]+s[h])/2; };
  const mq=med(pts.map(p=>p.q)), mm=med(ys);
  let out='<svg viewBox="0 0 '+W+' '+H+'" width="100%" role="img" aria-label="Matriz volume e margem" style="display:block;font-family:var(--ui)">';
  out+='<rect x="'+X(mq)+'" y="'+pt+'" width="'+(pl+iw-X(mq))+'" height="'+(Y(mm)-pt)+'" fill="color-mix(in srgb,var(--ok) 10%,transparent)"/>';
  out+='<line x1="'+X(mq)+'" x2="'+X(mq)+'" y1="'+pt+'" y2="'+(pt+ih)+'" stroke="var(--line)" stroke-dasharray="4 4"/><line x1="'+pl+'" x2="'+(pl+iw)+'" y1="'+Y(mm)+'" y2="'+Y(mm)+'" stroke="var(--line)" stroke-dasharray="4 4"/>';
  const ql=(x,y,t,a)=>'<text x="'+x+'" y="'+y+'" text-anchor="'+a+'" font-size="12" font-weight="600" fill="var(--muted)">'+t+'</text>';
  out+=ql(pl+iw-6,pt+16,'Estrelas','end')+ql(pl+6,pt+16,'Nicho rentável','start')+ql(pl+iw-6,pt+ih-8,'Popular, margem baixa','end')+ql(pl+6,pt+ih-8,'A rever','start');
  out+='<line x1="'+pl+'" x2="'+(pl+iw)+'" y1="'+(pt+ih)+'" y2="'+(pt+ih)+'" stroke="var(--muted)"/><line x1="'+pl+'" x2="'+pl+'" y1="'+pt+'" y2="'+(pt+ih)+'" stroke="var(--muted)"/>';
  out+='<text x="'+(pl+iw/2)+'" y="'+(H-8)+'" text-anchor="middle" font-size="12" fill="var(--muted)">Cookies vendidas →</text><text x="14" y="'+(pt+ih/2)+'" text-anchor="middle" font-size="12" fill="var(--muted)" transform="rotate(-90 14 '+(pt+ih/2)+')">Margem →</text>';
  // etiquetas: experimenta direita, esquerda, cima e baixo e fica com a primeira que não choca
  const boxes=pts.map(p=>({x1:X(p.q)-10,x2:X(p.q)+10,y1:Y(p.m)-10,y2:Y(p.m)+10}));
  const hit=(b)=>boxes.some(o=>b.x1<o.x2&&b.x2>o.x1&&b.y1<o.y2&&b.y2>o.y1) || b.x1<pl || b.x2>W-4 || b.y1<pt || b.y2>pt+ih;
  for (const p of pts){ out+='<g><title>'+esc(p.name)+': '+p.q+' vendidas, margem '+pct(p.m)+'</title><circle cx="'+X(p.q)+'" cy="'+Y(p.m)+'" r="9" fill="'+esc(p.color)+'" stroke="var(--panel)" stroke-width="2"/></g>'; }
  for (const p of pts.slice().sort((a,b)=>b.q-a.q)){
    const x=X(p.q), y=Y(p.m), w=p.name.length*7.4+4, h=16;
    const cands=[[x+13,y-h/2,'start'],[x-13-w,y-h/2,'end'],[x-w/2,y-12-h,'middle'],[x-w/2,y+12,'middle'],[x+13,y-h/2-15,'start'],[x+13,y-h/2+15,'start'],[x-13-w,y-h/2-15,'end'],[x-13-w,y-h/2+15,'end']];
    let c=cands.find(([bx,by])=>!hit({x1:bx,x2:bx+w,y1:by,y2:by+h})) || cands[0];
    boxes.push({x1:c[0],x2:c[0]+w,y1:c[1],y2:c[1]+h});
    const tx = c[2]==='start'?c[0]: c[2]==='end'?c[0]+w: c[0]+w/2;
    out+='<text x="'+tx+'" y="'+(c[1]+12)+'" text-anchor="'+c[2]+'" font-size="12.5" font-weight="600" fill="var(--ink)" pointer-events="none">'+esc(p.name)+'</text>';
  }
  return out+'</svg>';
}
function delta(cur,prev,inv){
  if (!prev) return '';
  const d=(cur-prev)/Math.abs(prev); const good=inv?d<=0:d>=0;
  return '<span class="tag '+(good?'ok':'bad')+'">'+(d>=0?'▲ ':'▼ ')+pct(Math.abs(d))+'</span>';
}
function splitBar(parts,fmt){
  fmt=fmt||eur; const tot=parts.reduce((s,p)=>s+p.v,0)||1;
  return '<div class="split">'+parts.filter(p=>p.v>0).map(p=>'<i style="width:'+(p.v/tot*100)+'%;background:'+p.c+'" title="'+esc(p.l)+'"></i>').join('')+'</div>'+
    '<div class="legend">'+parts.map(p=>'<div class="row between small"><span><span class="swatch" style="background:'+p.c+'"></span>'+esc(p.l)+(p.sub?' <span class="muted">'+p.sub+'</span>':'')+'</span><b class="num">'+fmt(p.v)+' <span class="muted" style="font-weight:500">'+pct(p.v/tot)+'</span></b></div>').join('')+'</div>';
}
const bar=(v,max,color)=>'<div class="margin-bar" style="flex:1;min-width:60px"><i style="width:'+(max?Math.max(0,v/max*100):0)+'%;background:'+(color||'var(--bord)')+'"></i></div>';
const kpi=(l,v,sub,cls)=>'<div class="kpi"><span>'+l+'</span><b class="num'+(cls?' '+cls:'')+'">'+v+'</b>'+(sub?'<small>'+sub+'</small>':'<small>&nbsp;</small>')+'</div>';
const panel=(title,body,extra)=>'<div class="panel"'+(extra||'')+'><h2>'+title+'</h2>'+body+'</div>';
const note=t=>'<p class="small muted" style="margin:10px 0 0">'+t+'</p>';

/* ---------- página ---------- */
function statsCtx(){
  const s_=ui.stats;
  let [from,to] = s_.preset==='custom' ? [s_.from||today().slice(0,8)+'01', s_.to||today()] : presetRange(s_.preset);
  if (from>to) [from,to]=[to,from];
  const days=daysBetween(from,to);
  const g = s_.gran==='auto' ? (days<=31?'dia':days<=120?'semana':'mes') : s_.gran;
  const k=rangeStats(from,to,g); const p=rangeStats(addDays(from,-days),addDays(from,-1),g);
  return {from,to,days,g,k,p,keys:bucketKeys(from,to,g)};
}
function flavorRows(k,p){
  const rows=S.recipes.filter(r=>r.active || k.flavors[r.id]).map(r=>{ const f=k.flavors[r.id]||{q:0,rev:0,cost:0}; const pf=p.flavors[r.id]||{q:0}; return {r,q:f.q,rev:f.rev,cost:f.cost,profit:f.rev-f.cost,m:f.rev?(f.rev-f.cost)/f.rev:0,pq:pf.q}; });
  const tot=rows.reduce((s,x)=>s+x.q,0)||1; rows.forEach(x=>x.share=x.q/tot); return rows;
}
function custRows(k){
  const tot=Object.values(k.customers).reduce((s,c)=>s+c.rev,0)||1;
  return Object.entries(k.customers).map(([id,c])=>({c:C(id),rev:c.rev,n:c.n,share:c.rev/tot,st:C(id)?custStats(C(id)):null})).filter(x=>x.c).sort((a,b)=>b.rev-a.rev);
}
function vEstatisticas(){
  const s_=ui.stats; const X=statsCtx(); const {from,to,days,k,p}=X;
  const head='<div class="head"><div><h1>Estatísticas</h1><p>As contas da Oh My Cookie: o que vende, quem compra, quanto custa e o que fica.</p></div></div>'+
    '<div class="panel" style="margin-bottom:14px"><div class="row between"><div class="seg">'+PRESETS.map(([k2,l])=>'<button data-act="statsPreset" data-k="'+k2+'" aria-pressed="'+(s_.preset===k2)+'">'+l+'</button>').join('')+'</div>'+
      '<div class="row"><input type="date" data-srange="from" value="'+from+'" style="width:auto" aria-label="De"><span class="muted">até</span><input type="date" data-srange="to" value="'+to+'" style="width:auto" aria-label="Até"></div></div>'+
      '<div class="small muted" style="margin-top:8px">'+fmtDate(from)+' – '+fmtDate(to)+' · '+days+' dias · as setas comparam com os '+days+' dias anteriores</div></div>'+
    '<div class="tabs" role="tablist">'+STABS.map(([k2,l])=>'<button role="tab" data-act="statsTab" data-k="'+k2+'" aria-selected="'+(s_.tab===k2)+'">'+l+'</button>').join('')+'</div>';
  const fn={resumo:tResumo,sabores:tSabores,clientes:tClientes,custos:tCustos,metas:tMetas,feiras:tFeiras}[s_.tab]||tResumo;
  return head+fn(X);
}

/* ---------- Resumo ---------- */
function tResumo(X){
  const {k,p,keys,g,from,to}=X; const avg=k.tx?k.revenue/k.tx:0;
  const fr=flavorRows(k,p).filter(x=>x.r.active); const byQ=fr.slice().sort((a,b)=>b.q-a.q);
  const top=byQ.slice(0,3), bottom=byQ.slice(-3).reverse(); const custs=custRows(k).slice(0,5);
  const line=(l,v,cls='')=>'<div class="rl '+cls+'"><span>'+l+'</span><span class="num">'+eur(v)+'</span></div>';
  const fl=x=>'<div class="li"><span class="swatch" style="background:'+esc(x.r.color)+'"></span><div class="grow t">'+esc(x.r.name)+'</div><b class="num">'+x.q+'</b>'+delta(x.q,x.pq)+'</div>';
  return '<div class="kpis">'+kpi('Faturação',eur(k.revenue),delta(k.revenue,p.revenue))+kpi('Lucro líquido',eur(k.net),delta(k.net,p.net),k.net<0?'neg':'')+
      kpi('Margem',k.revenue?pct(k.net/k.revenue):'—','depois de todos os custos')+kpi('Vendas',k.tx,k.cookies+' cookies')+kpi('Ticket médio',eur(avg),delta(avg,p.tx?p.revenue/p.tx:0))+'</div>'+
    '<div class="grid g3" style="align-items:start;margin-bottom:16px">'+
      panel('Mais vendidas',top.length&&top[0].q?'<div class="list">'+top.map(fl).join('')+'</div>':'<p class="muted">Sem vendas.</p>')+
      panel('Menos vendidas',bottom.length?'<div class="list">'+bottom.map(fl).join('')+'</div>':'<p class="muted">Sem sabores ativos.</p>')+
      panel('Quem compra mais',custs.length?'<div class="list">'+custs.map((x,i)=>'<div class="li" style="cursor:pointer" data-act="editCust" data-id="'+x.c.id+'"><span class="muted num" style="width:16px">'+(i+1)+'</span><div class="grow t">'+esc(x.c.name)+'</div><b class="num">'+eur(x.rev)+'</b></div>').join('')+'</div>':'<p class="muted">Sem encomendas online.</p>')+
    '</div>'+
    '<div class="panel"><div class="row between"><h2>Evolução</h2><div class="row"><div class="legend-inline small"><span><span class="swatch" style="background:var(--bord)"></span>Online</span><span><span class="swatch" style="background:var(--must)"></span>Feiras</span><span><span class="swatch" style="background:var(--ok)"></span>Lucro antes de custos fixos</span></div>'+
      '<div class="seg">'+[['auto','Auto'],['dia','Dia'],['semana','Semana'],['mes','Mês']].map(([k2,l])=>'<button data-act="statsGran" data-k="'+k2+'" aria-pressed="'+(ui.stats.gran===k2)+'">'+l+'</button>').join('')+'</div></div></div>'+
      '<div class="tw" style="margin-top:10px">'+barsChart(keys,keys.map(x=>bucketLabel(x,g)),[{name:'Online',color:'var(--bord)',values:keys.map(x=>(k.buckets[x]||{}).online||0)},{name:'Feiras',color:'var(--must)',values:keys.map(x=>(k.buckets[x]||{}).fair||0)}],{name:'Lucro',color:'var(--ok)',values:keys.map(x=>(k.buckets[x]||{}).profit||0)})+'</div></div>'+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+
      '<div><div class="receipt"><div class="rhead"><b>Contas do período</b><div class="small muted">'+fmtDate(from)+' – '+fmtDate(to)+'</div></div>'+
        line('Vendas online',k.online)+(k.shipCharged?line('Portes cobrados',k.shipCharged,'sub'):'')+line('Vendas em feiras',k.fair)+line('Total faturado',k.revenue,'tot')+
        line('Ingredientes e embalagem',k.goods+k.fairGoods,'minus')+line('Envios DPD',k.ship,'minus sub')+line('Custos das feiras',k.fairCosts,'minus sub')+line('Comissões de pagamento',k.fees,'minus sub')+line('Quebras',k.breaks,'minus sub')+line('Custos fixos (proporcionais)',k.fixed,'minus sub')+
        '<div class="rl net'+(k.net<0?' neg':'')+'"><small>Lucro líquido</small><span class="num">'+eur(k.net)+'</span></div></div></div>'+
      '<div class="stack">'+panel('Por canal',splitBar(['instagram','whatsapp','outro','feira'].map(c=>({l:CH_NAME[c],v:k.channels[c].rev,c:CH_COL[c],sub:k.channels[c].n+(c==='feira'?' vendas':' enc.')}))))+
        panel('Por método de pagamento',splitBar(PAY.map(([id,l],i)=>({l,v:k.pay[id]||0,c:['#C9A24A','var(--bord)','var(--muted)','#2F7A46'][i]}))))+'</div>'+
    '</div>';
}

/* ---------- Sabores ---------- */
function tSabores(X){
  const {k,p,keys,g}=X; const rows=flavorRows(k,p);
  const sort=ui.stats.sort||'qty';
  rows.sort((a,b)=> sort==='profit'?b.profit-a.profit : sort==='margin'?b.m-a.m : b.q-a.q);
  const byQ=rows.filter(x=>x.r.active).slice().sort((a,b)=>b.q-a.q); const best=byQ[0], worst=byQ[byQ.length-1];
  const maxQ=Math.max(1,...rows.map(x=>x.q)), maxP=Math.max(1,...rows.map(x=>x.profit));
  const table='<div class="row between" style="margin-bottom:8px"><span class="small muted">Ordenar por</span><div class="seg">'+[['qty','Vendidas'],['profit','Lucro €'],['margin','Margem %']].map(([k2,l])=>'<button data-act="statsSort" data-k="'+k2+'" aria-pressed="'+(sort===k2)+'">'+l+'</button>').join('')+'</div></div>'+
    '<div class="tw"><table><thead><tr><th>Sabor</th><th>Vendidas</th><th class="r">vs. antes</th><th class="r">Faturação</th><th>Lucro</th><th class="r">Margem</th><th class="r">% do total</th></tr></thead><tbody>'+
    rows.map(x=>'<tr><td style="white-space:nowrap"><span class="swatch" style="background:'+esc(x.r.color)+'"></span><b>'+esc(x.r.name)+'</b>'+(best&&x===best&&x.q?' <span class="tag ok">mais vendida</span>':'')+(worst&&x===worst&&byQ.length>1?' <span class="tag bad">menos vendida</span>':'')+(x.r.seasonal?' <span class="tag bord">sazonal</span>':'')+'</td>'+
      '<td style="min-width:130px"><div class="row" style="flex-wrap:nowrap;gap:8px">'+bar(x.q,maxQ,esc(x.r.color))+'<b class="num">'+x.q+'</b></div></td><td class="r">'+(delta(x.q,x.pq)||'<span class="muted small">—</span>')+'</td>'+
      '<td class="r num">'+eur(x.rev)+'</td><td style="min-width:130px"><div class="row" style="flex-wrap:nowrap;gap:8px">'+bar(x.profit,maxP,'var(--ok)')+'<b class="num">'+eur(x.profit)+'</b></div></td><td class="r num">'+(x.rev?pct(x.m):'—')+'</td><td class="r num">'+pct(x.share)+'</td></tr>').join('')+
    '</tbody></table></div>'+note('Na caixa degustação, o preço é repartido igualmente pelos sabores que leva.');
  const sold=rows.filter(x=>x.q>0);
  const matrix=sold.length>=2?matrixChart(sold.map(x=>({name:x.r.name,color:x.r.color,q:x.q,m:x.m})))+note('As linhas tracejadas são a mediana. <b>Estrelas</b>: vendem muito e dão margem. <b>Nicho rentável</b>: margem boa, pouco volume (vale divulgar). <b>Popular, margem baixa</b>: rever preço ou custo. <b>A rever</b>: candidatas a sair do menu.'):'<p class="muted">Precisa de pelo menos 2 sabores vendidos no período.</p>';
  const top=sold.slice().sort((a,b)=>b.q-a.q);
  const evo=top.length?linesChart(keys,keys.map(x=>bucketLabel(x,g)),top.map(x=>({name:x.r.name,color:x.r.color,values:keys.map(b=>(k.fb[b]||{})[x.r.id]||0)})))+'<div class="legend-inline small" style="margin-top:8px">'+top.map(x=>'<span><span class="swatch" style="background:'+esc(x.r.color)+'"></span>'+esc(x.r.name)+'</span>').join('')+'</div>':'<p class="muted">Sem vendas no período.</p>';
  const seas=rows.filter(x=>x.r.seasonal), perm=rows.filter(x=>!x.r.seasonal);
  const sRev=seas.reduce((s,x)=>s+x.rev,0), pRev=perm.reduce((s,x)=>s+x.rev,0);
  const seasPanel = seas.length ? splitBar([{l:'Permanentes',v:pRev,c:'var(--bord)',sub:perm.reduce((s,x)=>s+x.q,0)+' cookies'},{l:'Sazonais',v:sRev,c:'var(--must)',sub:seas.reduce((s,x)=>s+x.q,0)+' cookies'}])+
      note('Se a faturação total sobe nos meses com sazonais, estão a trazer vendas novas; se fica igual, estão só a substituir os outros sabores. Compara os períodos com e sem sazonais.')
    : '<p class="muted">Ainda não tens sabores marcados como sazonais.</p>';
  // caixa degustação
  const first=firstOrderMap(); const boxBuyers=new Set(); const boxDate={};
  for (const o of S.orders){ if(o.status==='cancelada'||!o.customerId) continue; if(o.lines.some(l=>l.type==='box')){ const d=orderDate(o); if(!boxDate[o.customerId]||d<boxDate[o.customerId]) boxDate[o.customerId]=d; boxBuyers.add(o.customerId); } }
  let back=0; for (const cid of boxBuyers){ if (S.orders.some(o=>o.customerId===cid && o.status!=='cancelada' && orderDate(o)>boxDate[cid])) back++; }
  const boxPanel = '<div class="grid g3 num" style="gap:10px"><div><div class="small muted">Caixas vendidas</div><b style="font-size:22px">'+k.boxQty+'</b></div><div><div class="small muted">% da faturação</div><b style="font-size:22px">'+(k.revenue?pct(k.boxRev/k.revenue):'—')+'</b></div><div><div class="small muted">Voltaram a comprar</div><b style="font-size:22px">'+(boxBuyers.size?pct(back/boxBuyers.size):'—')+'</b></div></div>'+
    note(boxBuyers.size? back+' de '+boxBuyers.size+' clientes que compraram uma caixa fizeram depois outra encomenda (desde sempre).':'Ainda ninguém comprou uma caixa degustação online.');
  return panel('Ranking de sabores',table)+
    '<div style="margin-top:16px">'+panel('Matriz volume × margem',matrix)+'</div>'+
    '<div style="margin-top:16px">'+panel('Evolução de cada sabor',evo)+'</div>'+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+panel('Sazonais vs. permanentes',seasPanel)+panel('Caixa degustação',boxPanel)+'</div>';
}

/* ---------- Clientes ---------- */
function tClientes(X){
  const {k,keys,g}=X; const rows=custRows(k); const maxR=rows.length?rows[0].rev:1;
  const table = rows.length ? '<div class="tw"><table><thead><tr><th>#</th><th>Cliente</th><th>Gasto no período</th><th class="r">Encomendas</th><th class="r">Ticket médio</th><th class="r">% do total</th><th>Favorito</th><th>Última</th></tr></thead><tbody>'+
    rows.slice(0,25).map((x,i)=>'<tr style="cursor:pointer" data-act="editCust" data-id="'+x.c.id+'"><td class="muted num">'+(i+1)+'</td><td><b>'+esc(x.c.name)+'</b>'+(x.st.n>1?' <span class="tag ok">recorrente</span>':'')+'</td><td style="min-width:150px"><div class="row" style="flex-wrap:nowrap;gap:8px">'+bar(x.rev,maxR)+'<b class="num">'+eur(x.rev)+'</b></div></td><td class="r num">'+x.n+'</td><td class="r num">'+eur(x.rev/x.n)+'</td><td class="r num">'+pct(x.share)+'</td><td>'+esc(x.st.fav||'—')+'</td><td class="small">'+(x.st.last?fmtDate(x.st.last.slice(0,10)):'—')+'</td></tr>').join('')+'</tbody></table></div>'+
    (rows.length>=5?note('Os 5 primeiros valem '+pct(rows.slice(0,5).reduce((s,x)=>s+x.share,0))+' da faturação online do período.'):'')
    : '<p class="muted">Sem encomendas online no período.</p>';
  // novos vs recorrentes
  const nr='<div class="grid g2 num" style="gap:10px;margin-bottom:10px"><div><div class="small muted">Clientes novos</div><b style="font-size:22px">'+k.newCust.size+'</b><div class="small muted">'+eur(k.newRev)+'</div></div><div><div class="small muted">Clientes que voltaram</div><b style="font-size:22px">'+k.retCust.size+'</b><div class="small muted">'+eur(k.retRev)+'</div></div></div>'+
    (k.newRev+k.retRev? barsChart(keys,keys.map(x=>bucketLabel(x,g)),[{name:'Recorrentes',color:'var(--bord)',values:keys.map(x=>(k.buckets[x]||{}).retRev||0)},{name:'Novos',color:'var(--must)',values:keys.map(x=>(k.buckets[x]||{}).newRev||0)}],null,null,460):'')+
    '<div class="legend-inline small" style="margin-top:6px"><span><span class="swatch" style="background:var(--bord)"></span>Recorrentes</span><span><span class="swatch" style="background:var(--must)"></span>Novos</span></div>';
  // adormecidos
  const dd=n(S.settings.dormantDays)||60; const t=today();
  const dorm=S.customers.map(c=>({c,s:custStats(c)})).filter(x=>x.s.n>0 && x.s.last && daysBetween(x.s.last.slice(0,10),t)-1>dd).sort((a,b)=>b.s.spent-a.s.spent);
  const dormP='<div class="row" style="margin-bottom:10px"><label class="f" style="flex-direction:row;align-items:center;gap:8px">Sem comprar há mais de<input inputmode="numeric" data-set="dormantDays" value="'+dd+'" style="width:70px">dias</label></div>'+
    (dorm.length?'<div class="list">'+dorm.slice(0,15).map(x=>'<div class="li" style="cursor:pointer" data-act="editCust" data-id="'+x.c.id+'"><div class="grow"><div class="t">'+esc(x.c.name)+'</div><div class="small muted">'+(x.c.instagram?'@'+esc(x.c.instagram)+' · ':'')+(x.c.phone?esc(x.c.phone)+' · ':'')+'há '+(daysBetween(x.s.last.slice(0,10),t)-1)+' dias · gostava de '+esc(x.s.fav||'—')+'</div></div><b class="num">'+eur(x.s.spent)+'</b></div>').join('')+'</div>':'<p class="muted">Ninguém adormecido. 🎉</p>');
  // LTV
  const all=S.customers.map(c=>custStats(c)).filter(s=>s.n>0);
  const gaps=[]; for (const c of S.customers){ const ds=S.orders.filter(o=>o.customerId===c.id&&o.status!=='cancelada').map(orderDate).filter(Boolean).sort(); for(let i=1;i<ds.length;i++) gaps.push(daysBetween(ds[i-1],ds[i])-1); }
  const rep=all.filter(s=>s.n>1).length;
  const ltv='<div class="grid g2 num" style="gap:14px"><div><div class="small muted">Gasto médio por cliente</div><b style="font-size:22px">'+eur(all.length?all.reduce((s,x)=>s+x.spent,0)/all.length:0)+'</b></div>'+
    '<div><div class="small muted">Encomendas por cliente</div><b style="font-size:22px">'+fmtN(all.length?all.reduce((s,x)=>s+x.n,0)/all.length:0,1)+'</b></div>'+
    '<div><div class="small muted">Taxa de recompra</div><b style="font-size:22px">'+(all.length?pct(rep/all.length):'—')+'</b></div>'+
    '<div><div class="small muted">Volta ao fim de</div><b style="font-size:22px">'+(gaps.length?Math.round(gaps.reduce((a,b)=>a+b,0)/gaps.length)+' dias':'—')+'</b></div></div>'+note('Desde sempre, com todos os clientes com encomendas.');
  // localidades
  const cities=Object.entries(k.cities).sort((a,b)=>b[1]-a[1]); const maxC=cities.length?cities[0][1]:1;
  const cityP=cities.length?'<div class="list">'+cities.slice(0,12).map(([c,v])=>'<div class="li"><span class="grow t" style="min-width:110px">'+esc(c)+'</span>'+bar(v,maxC,'var(--bord)')+'<b class="num" style="min-width:80px;text-align:right">'+eur(v)+'</b></div>').join('')+'</div>'+note('Baseado na localidade da ficha de cada cliente.'):'<p class="muted">Sem encomendas online no período.</p>';
  // canais
  const chRow=c=>{ const x=k.channels[c]; const custs=[...x.cust]; const rc=custs.filter(id=>(custStats(C(id)||{id}).n||0)>1).length; return '<tr><td><span class="swatch" style="background:'+CH_COL[c]+'"></span>'+CH_NAME[c]+'</td><td class="r num">'+x.n+'</td><td class="r num">'+eur(x.rev)+'</td><td class="r num">'+(x.n?eur(x.rev/x.n):'—')+'</td><td class="r num">'+custs.length+'</td><td class="r num">'+(custs.length?pct(rc/custs.length):'—')+'</td></tr>'; };
  const chP='<div class="tw"><table><thead><tr><th>Canal</th><th class="r">Encomendas</th><th class="r">Faturação</th><th class="r">Ticket médio</th><th class="r">Clientes</th><th class="r">Recorrentes</th></tr></thead><tbody>'+['instagram','whatsapp','outro'].map(chRow).join('')+'</tbody></table></div>';
  return panel('Quem compra mais',table)+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+panel('Novos vs. recorrentes',nr)+panel('Clientes adormecidos',dormP)+'</div>'+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+panel('Valor de um cliente',ltv)+panel('Por localidade',cityP)+'</div>'+
    '<div style="margin-top:16px">'+panel('Instagram vs. WhatsApp',chP)+'</div>';
}

/* ---------- Custos e preços ---------- */
function ppuAt(ing,d){ const ps=(ing.purchases||[]).filter(x=>x.qty>0).slice().sort((a,b)=>(a.date||'').localeCompare(b.date||'')); if(!ps.length) return null; let p=ps[0]; for(const x of ps) if((x.date||'')<=d) p=x; return p.price/p.qty; }
function versionAt(r,d){ let v=r.versions[0]; for(const x of r.versions) if((x.date||'')<=d) v=x; return v; }
function costAt(r,d){ const v=versionAt(r,d); const y=Math.max(n(v.yield)||1,1e-4); let t=0;
  for(const it of v.items||[]){ const ing=I(it.ingId); const pp=ing&&ppuAt(ing,d); if(pp!=null) t+=pp*n(it.qty); } t/=y;
  for(const it of v.packaging||[]){ const ing=I(it.ingId); const pp=ing&&ppuAt(ing,d); if(pp!=null) t+=pp*n(it.qty); } return t; }
function lowMargin(){ const lim=(n(S.settings.marginAlert)||0)/100; return activeRecipes().filter(r=>n(r.price)>0 && (cur(r).items||[]).length && (n(r.price)-costOf(r).total)/n(r.price)<lim); }
function tCustos(X){
  const {k,from,to}=X; const rows=flavorRows(k,X.p);
  // 11 evolução do custo por cookie (por mês, até 12 pontos)
  let months=[]; let m=shiftMonth(to.slice(0,7),-11); if(m<from.slice(0,7)) m=from.slice(0,7); while(m<=to.slice(0,7)&&months.length<24){ months.push(m); m=shiftMonth(m,1); }
  if (months.length<2) months=[shiftMonth(to.slice(0,7),-1),to.slice(0,7)];
  const lim=n(S.settings.marginAlert)||0;
  const costRows=activeRecipes().filter(r=>(cur(r).items||[]).length).map(r=>{ const vals=months.map(mm=>costAt(r,monthEnd(mm))); vals[vals.length-1]=costOf(r).total; const c0=vals[0], c1=vals[vals.length-1]; const price=n(r.price); const mg=price?(price-c1)/price:null; return {r,vals,c0,c1,ch:c0?(c1-c0)/c0:0,mg}; });
  const costP = costRows.length ? '<div class="row" style="margin-bottom:10px"><label class="f" style="flex-direction:row;align-items:center;gap:8px">Avisar quando a margem descer abaixo de<input inputmode="numeric" data-set="marginAlert" value="'+lim+'" style="width:64px">%</label></div>'+
    '<div class="tw"><table><thead><tr><th>Sabor</th><th>Tendência</th><th class="r">Custo em '+esc(bucketLabel(months[0],'mes'))+'</th><th class="r">Custo hoje</th><th class="r">Variação</th><th class="r">Margem atual</th></tr></thead><tbody>'+
    costRows.map(x=>'<tr><td><span class="swatch" style="background:'+esc(x.r.color)+'"></span><b>'+esc(x.r.name)+'</b></td><td>'+sparkline(x.vals,x.r.color)+'</td><td class="r num">'+eur(x.c0)+'</td><td class="r num"><b>'+eur(x.c1)+'</b></td><td class="r">'+(Math.abs(x.ch)>0.0005?'<span class="tag '+(x.ch>0?'bad':'ok')+'">'+(x.ch>0?'+':'−')+pct(Math.abs(x.ch))+'</span>':'<span class="muted small">igual</span>')+'</td><td class="r">'+(x.mg==null?'<span class="tag warn">sem preço</span>':'<span class="tag '+(x.mg*100<lim?'bad':'ok')+'">'+pct(x.mg)+'</span>')+'</td></tr>').join('')+'</tbody></table></div>'+
    note('Usa o preço de cada ingrediente e a versão da receita em vigor em cada mês.')
    : '<p class="muted">Preenche as receitas para acompanhar o custo.</p>';
  // 12 ingredientes que mais pesam
  const ingSpend={}; for (const x of rows){ if(!x.q) continue; const v=cur(x.r); const y=Math.max(n(v.yield)||1,1e-4);
    for (const it of v.items||[]){ const ing=I(it.ingId); const pp=ing&&ppu(ing); if(pp!=null) ingSpend[ing.id]=(ingSpend[ing.id]||0)+pp*n(it.qty)/y*x.q; }
    for (const it of v.packaging||[]){ const ing=I(it.ingId); const pp=ing&&ppu(ing); if(pp!=null) ingSpend[ing.id]=(ingSpend[ing.id]||0)+pp*n(it.qty)*x.q; } }
  const ings=Object.entries(ingSpend).sort((a,b)=>b[1]-a[1]); const ingTot=ings.reduce((s,x)=>s+x[1],0);
  const pal=['var(--bord)','#C9A24A','#2F7A46','#A0672F','#6B3A22'];
  const ingP = ings.length ? splitBar([...ings.slice(0,5).map(([id,v],i)=>({l:I(id).name,v,c:pal[i]})),...(ings.length>5?[{l:'Restantes',v:ings.slice(5).reduce((s,x)=>s+x[1],0),c:'var(--line)'}]:[])])+
    note('Os 5 primeiros valem '+pct(ings.slice(0,5).reduce((s,x)=>s+x[1],0)/(ingTot||1))+' do custo das cookies vendidas. É aí que vale a pena procurar melhor preço.')
    : '<p class="muted">Sem cookies vendidas com receita preenchida.</p>';
  // 13 simulador
  const sel=activeRecipes().filter(r=>n(r.price)>0);
  const sim = sel.length ? '<div class="fields"><label class="f">Sabor<select id="sim_r" data-sim="1">'+sel.map(r=>'<option value="'+r.id+'">'+esc(r.name)+'</option>').join('')+'</select></label><label class="f">Novo preço (€)<input id="sim_p" data-sim="1" inputmode="decimal" placeholder="ex.: 3,80"></label><label class="f">Cookies por período<input id="sim_q" data-sim="1" inputmode="numeric" placeholder="as do período"></label></div><div id="sim_out" style="margin-top:12px"></div>'+
    note('Assume que vendes a mesma quantidade. Na prática, uma subida grande pode baixar um pouco as vendas.')
    : '<p class="muted">Define preços de venda nas receitas.</p>';
  // 14 portes
  const res=k.shipCharged-k.ship;
  const shipP='<div class="grid g3 num" style="gap:10px"><div><div class="small muted">Envios</div><b style="font-size:22px">'+k.shipN+'</b></div><div><div class="small muted">Cobrado − pago</div><b style="font-size:22px">'+eur(k.shipCharged)+' − '+eur(k.ship)+'</b></div><div><div class="small muted">Resultado</div><b style="font-size:22px;color:'+(res<-0.005?'var(--bad)':res>0.005?'var(--ok)':'inherit')+'">'+eur(res)+'</b></div></div>'+
    note(res<-0.005?'Os portes estão a dar prejuízo: considera ajustar o valor cobrado.':res>0.005?'Os portes estão a dar algum lucro.':'Os portes estão a empatar.');
  // 15 quebras
  const prodTot=Object.values(k.produced).reduce((a,b)=>a+b,0), brTot=Object.values(k.breakQty).reduce((a,b)=>a+b,0);
  const brRows=activeRecipes().map(r=>({r,pr:k.produced[r.id]||0,br:k.breakQty[r.id]||0})).filter(x=>x.pr||x.br).sort((a,b)=>(b.br/(b.pr||1))-(a.br/(a.pr||1)));
  const reasons=Object.entries(k.breakReasons).sort((a,b)=>b[1].cost-a[1].cost);
  const brP='<div class="grid g2 num" style="gap:10px;margin-bottom:10px"><div><div class="small muted">Taxa de quebra</div><b style="font-size:22px">'+(prodTot?pct(brTot/prodTot):'—')+'</b><div class="small muted">'+brTot+' de '+prodTot+' produzidas</div></div><div><div class="small muted">Custo perdido</div><b style="font-size:22px">'+eur(k.breaks)+'</b></div></div>'+
    (brRows.length?'<div class="tw"><table><thead><tr><th>Sabor</th><th class="r">Produzidas</th><th class="r">Quebras</th><th class="r">Taxa</th></tr></thead><tbody>'+brRows.map(x=>'<tr><td><span class="swatch" style="background:'+esc(x.r.color)+'"></span>'+esc(x.r.name)+'</td><td class="r num">'+x.pr+'</td><td class="r num">'+x.br+'</td><td class="r num">'+(x.pr?pct(x.br/x.pr):'—')+'</td></tr>').join('')+'</tbody></table></div>':'')+
    (reasons.length?'<h3 style="margin:14px 0 6px">Por motivo</h3><div class="list">'+reasons.map(([r,x])=>'<div class="li"><div class="grow"><div class="t">'+esc(r)+'</div><div class="small muted">'+x.q+' cookies'+(x.fair?' · já incluído no custo das feiras':'')+'</div></div><b class="num">'+eur(x.cost)+'</b></div>').join('')+'</div>':'<p class="muted">Sem quebras no período. 🍪</p>');
  return panel('Custo por cookie ao longo do tempo',costP)+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+panel('Ingredientes que mais pesam',ingP)+panel('Simulador de preço',sim)+'</div>'+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+panel('Portes DPD',shipP)+panel('Quebras',brP)+'</div>';
}
function simUpdate(){
  const out=document.getElementById('sim_out'); if(!out) return;
  const r=R(document.getElementById('sim_r').value); if(!r) return;
  const X=statsCtx(); const f=X.k.flavors[r.id]||{q:0};
  const qIn=document.getElementById('sim_q').value; const q = qIn!=='' ? Math.max(0,Math.round(n(qIn))) : f.q;
  const np=n(document.getElementById('sim_p').value); const c=costOf(r).total; const op=n(r.price);
  if (!q){ out.innerHTML='<p class="muted">Sem vendas deste sabor no período. Escreve uma quantidade para simular.</p>'; return; }
  if (!(np>0)){ out.innerHTML='<p class="muted">Com '+q+' cookies a '+eur(op)+': lucro de <b>'+eur((op-c)*q)+'</b> (margem '+pct((op-c)/op)+'). Escreve um novo preço para comparar.</p>'; return; }
  const a=(op-c)*q, b=(np-c)*q;
  out.innerHTML='<div class="grid g3 num" style="gap:10px"><div><div class="small muted">Hoje · '+eur(op)+'</div><b style="font-size:20px">'+eur(a)+'</b><div class="small muted">margem '+pct((op-c)/op)+'</div></div><div><div class="small muted">Com '+eur(np)+'</div><b style="font-size:20px">'+eur(b)+'</b><div class="small muted">margem '+pct((np-c)/np)+'</div></div><div><div class="small muted">Diferença em '+q+' cookies</div><b style="font-size:20px;color:'+(b>=a?'var(--ok)':'var(--bad)')+'">'+(b>=a?'+':'')+eur(b-a)+'</b></div></div>'+
    (np>op?'<p class="small muted" style="margin:8px 0 0">Mesmo que vendas menos, compensa enquanto venderes mais de <b>'+Math.ceil(a/(np-c))+'</b> cookies ('+pct(Math.ceil(a/(np-c))/q)+' do volume atual).</p>':'');
}

/* ---------- Metas e previsões ---------- */
function tMetas(X){
  const t=today(), m=t.slice(0,7), ms=m+'-01', me=monthEnd(m);
  const dim=daysBetween(ms,me), el=daysBetween(ms,t);
  const done=rangeStats(ms,t,'dia'); const full=rangeStats(ms,me,'dia');
  const sched=full.revenue-done.revenue; // encomendas já marcadas para o resto do mês
  const fixedM=S.fixedCosts.reduce((s,x)=>s+n(x.monthly),0);
  const projRev=done.revenue/el*dim; const rate=done.revenue?(done.net+done.fixed)/done.revenue:0; // margem antes de fixos
  const projNet=projRev*rate-fixedM;
  // 16 break-even
  const L=rangeStats(shiftMonth(m,-2)+'-01',t,'mes'); const fl=Object.values(L.flavors); const q=fl.reduce((s,x)=>s+x.q,0);
  const unit=q?(fl.reduce((s,x)=>s+x.rev-x.cost,0))/q:0;
  const be=unit>0?Math.ceil(fixedM/unit):null;
  const beP = fixedM ? '<div class="grid g3 num" style="gap:10px"><div><div class="small muted">Custos fixos por mês</div><b style="font-size:22px">'+eur(fixedM)+'</b></div><div><div class="small muted">Ganhas por cookie</div><b style="font-size:22px">'+(unit?eur(unit):'—')+'</b></div><div><div class="small muted">Cookies por mês para cobrir</div><b style="font-size:22px;color:var(--bord)">'+(be??'—')+'</b></div></div>'+
    (be?'<div style="margin-top:12px"><div class="row between small"><span>Este mês: '+done.cookies+' de '+be+'</span><b>'+pct(Math.min(1,done.cookies/be))+'</b></div><div class="pbar'+(done.cookies>=be?' done':'')+'"><i style="width:'+Math.min(100,done.cookies/be*100)+'%"></i></div></div>':'')+
    note('“Ganhas por cookie” = preço menos ingredientes e embalagem, em média nos últimos 3 meses.')
    : '<p class="muted">Adiciona os custos fixos mensais em Definições para ver o break-even.</p>';
  // 17 objetivos
  const gR=n(S.settings.goalRevenue), gP=n(S.settings.goalProfit);
  const prog=(l,v,goal)=>'<div style="margin-top:12px"><div class="row between small"><span>'+l+': <b>'+eur(v)+'</b>'+(goal?' de '+eur(goal):'')+'</span>'+(goal?'<b>'+pct(Math.max(0,v/goal))+'</b>':'')+'</div>'+(goal?'<div class="pbar'+(v>=goal?' done':'')+'"><i style="width:'+Math.max(0,Math.min(100,v/goal*100))+'%"></i></div>':'')+'</div>';
  const goalP='<div class="fields"><label class="f">Meta de faturação mensal (€)<input inputmode="decimal" data-set="goalRevenue" value="'+(gR||'')+'" placeholder="0"></label><label class="f">Meta de lucro mensal (€)<input inputmode="decimal" data-set="goalProfit" value="'+(gP||'')+'" placeholder="0"></label></div>'+
    prog('Faturado em '+monthLabel(m).toLowerCase(),done.revenue,gR)+prog('Lucro até agora',done.net,gP);
  // 18 previsão
  const fcP='<div class="grid g3 num" style="gap:10px"><div><div class="small muted">Até hoje ('+el+' de '+dim+' dias)</div><b style="font-size:22px">'+eur(done.revenue)+'</b></div><div><div class="small muted">Já agendado</div><b style="font-size:22px">'+eur(Math.max(0,sched))+'</b><div class="small muted">encomendas do resto do mês</div></div><div><div class="small muted">Previsão de fecho</div><b style="font-size:22px;color:var(--bord)">'+eur(Math.max(projRev,done.revenue+Math.max(0,sched)))+'</b></div></div>'+
    '<p class="small" style="margin:10px 0 0">Lucro líquido previsto: <b style="color:'+(projNet<0?'var(--bad)':'var(--ok)')+'">'+eur(projNet)+'</b>'+(gR?' · meta de faturação: '+(projRev>=gR?'<span class="tag ok">no caminho certo</span>':'<span class="tag bad">faltam '+eur(gR-projRev)+'</span>'):'')+'</p>'+
    note('Projeção ao ritmo dos primeiros '+el+' dias do mês. Fica mais fiável a partir da segunda semana.');
  // 19 pagamentos em atraso
  const unpaid=S.orders.filter(o=>!o.paid && o.status!=='cancelada').map(o=>({o,age:Math.max(0,daysBetween(orderDate(o)||t,t)-1)}));
  const bk=[['Até 7 dias',x=>x.age<=7,'var(--must)'],['7 a 30 dias',x=>x.age>7&&x.age<=30,'#C47A3A'],['Mais de 30 dias',x=>x.age>30,'var(--bad)']];
  const payP = unpaid.length ? splitBar(bk.map(([l,f,c])=>({l,v:unpaid.filter(f).reduce((s,x)=>s+orderTotal(x.o),0),c,sub:unpaid.filter(f).length+' enc.'})))+
    '<div class="list" style="margin-top:10px">'+unpaid.sort((a,b)=>b.age-a.age).slice(0,12).map(x=>'<div class="li" style="cursor:pointer" data-act="editOrder" data-id="'+x.o.id+'"><div class="grow"><div class="t">#'+x.o.number+' · '+esc(C(x.o.customerId)?.name||'—')+'</div><div class="small muted">há '+x.age+' dias</div></div><b class="num">'+eur(orderTotal(x.o))+'</b></div>').join('')+'</div>'
    : '<p class="muted">Tudo pago. 🎉</p>';
  return '<div class="grid g2" style="align-items:start">'+panel('Objetivos de '+monthLabel(m).toLowerCase(),goalP)+panel('Previsão do mês',fcP)+'</div>'+
    '<div class="grid g2" style="align-items:start;margin-top:16px">'+panel('Break-even mensal',beP)+panel('Pagamentos por receber',payP)+'</div>'+
    note('Este separador olha sempre para o mês atual, independentemente do período escolhido em cima.');
}

/* ---------- Feiras ---------- */
function fairRec(){ // recomendação com base nas feiras fechadas
  const past=S.fairs.filter(f=>f.status==='fechada').sort((a,b)=>(b.date||'').localeCompare(a.date||'')).slice(0,6);
  return {past, rows:activeRecipes().map(r=>{ const fs=past.filter(f=>f.loaded[r.id]>0); if(!fs.length) return {r,n:0};
    const L=fs.reduce((s,f)=>s+f.loaded[r.id],0), V=fs.reduce((s,f)=>s+(fairSoldMap(f)[r.id]||0),0); const st=L?V/L:0; const avgV=V/fs.length;
    const sug=Math.max(1,Math.ceil(avgV*(st>=0.95?1.25:st>=0.8?1.1:1.0)));
    return {r,n:fs.length,avgL:L/fs.length,avgV,st,sug}; })};
}
function fairHours(f){ const ts=f.sales.map(s=>new Date(s.time).getTime()).sort((a,b)=>a-b); const a=f.openedAt?new Date(f.openedAt).getTime():ts[0], b=f.closedAt?new Date(f.closedAt).getTime():ts[ts.length-1]; return a&&b&&b>a?Math.max(1,(b-a)/3600000):null; }
function tFeiras(X){
  const {k}=X;
  const rows=k.fairs.slice().sort((a,b)=>b.profit-a.profit);
  const tbl = rows.length ? '<div class="tw"><table><thead><tr><th>Feira</th><th class="r">Faturação</th><th class="r">Lucro</th><th class="r">Retorno</th><th class="r">Lucro/hora</th><th class="r">Escoamento</th></tr></thead><tbody>'+
    rows.map(x=>{ const h=fairHours(x.f); return '<tr style="cursor:pointer" data-act="openFairStats" data-id="'+x.f.id+'"><td><b>'+esc(x.f.name)+'</b><div class="small muted">'+fmtDate(x.f.date)+(x.f.location?' · '+esc(x.f.location):'')+'</div></td><td class="r num">'+eur(x.rev)+'</td><td class="r num" style="color:'+(x.profit<0?'var(--bad)':'var(--ok)')+'"><b>'+eur(x.profit)+'</b></td><td class="r num">'+(x.fx?pct(x.profit/x.fx):'—')+'</td><td class="r num">'+(h?eur(x.profit/h):'—')+'</td><td class="r num">'+x.sold+'/'+x.loaded+' <span class="muted">('+(x.loaded?pct(x.sold/x.loaded):'—')+')</span></td></tr>'; }).join('')+'</tbody></table></div>'+
    note('<b>Retorno</b> = lucro a dividir pelos custos fixos da feira (100% significa que ganhaste o dobro do que gastaste para ir). <b>Lucro/hora</b> conta do carregar da caixa ao fecho.')
    : '<p class="muted">Sem feiras no período.</p>';
  const R_=fairRec(); const plan=S.fairs.filter(f=>f.status==='plano');
  const recP = R_.past.length ? '<div class="tw"><table><thead><tr><th>Sabor</th><th class="r">Levaste (média)</th><th class="r">Vendeste (média)</th><th class="r">Escoamento</th><th class="r">Sugestão</th></tr></thead><tbody>'+
    R_.rows.map(x=>'<tr><td><span class="swatch" style="background:'+esc(x.r.color)+'"></span>'+esc(x.r.name)+'</td>'+(x.n?'<td class="r num">'+fmtN(x.avgL,0)+'</td><td class="r num">'+fmtN(x.avgV,0)+'</td><td class="r"><span class="tag '+(x.st>=0.95?'ok':x.st<0.6?'bad':'')+'">'+pct(x.st)+(x.st>=0.95?' esgotou':'')+'</span></td><td class="r num"><b>'+x.sug+'</b></td>':'<td colspan="4" class="r small muted">ainda não foi a feiras</td>')+'</tr>').join('')+'</tbody></table></div>'+
    note('Com base nas últimas '+R_.past.length+' feiras fechadas. Se um sabor esgotou, a sugestão leva mais 25%; se escoou mais de 80%, mais 10%.')+
    (plan.length?'<div class="row" style="margin-top:12px">'+plan.map(f=>'<button class="btn yel" data-act="applyRec" data-id="'+f.id+'">Usar em “'+esc(f.name)+'”</button>').join('')+'</div>':'')
    : '<p class="muted">Fecha pelo menos uma feira para receber sugestões de quantidades.</p>';
  const hrs=Object.keys(k.hours).map(Number).sort((a,b)=>a-b);
  const hrP = hrs.length ? (()=>{ const a=hrs[0], b=hrs[hrs.length-1]; const ks=[]; for(let h=a;h<=b;h++) ks.push(h); return barsChart(ks,ks.map(h=>h+'h'),[{name:'Vendas',color:'var(--must)',values:ks.map(h=>k.hours[h]||0)}])+note('Somatório das feiras do período. Mostra quando reforçar a banca e quando podes fazer uma pausa.'); })() : '<p class="muted">Sem vendas em feiras no período.</p>';
  return panel('Ranking de feiras',tbl)+'<div style="margin-top:16px">'+panel('Quanto levar na próxima feira',recP)+'</div>'+'<div style="margin-top:16px">'+panel('Vendas por hora',hrP)+'</div>';
}

/* ===================== Feiras ===================== */
const FSTATUS = { plano:['Em preparação','warn'], aberta:['A decorrer','ok'], fechada:['Fechada',''] };
function vFeiras(){
  if (ui.fairId && F(ui.fairId)) return vFeira(F(ui.fairId));
  const list=S.fairs.slice().sort((a,b)=>(b.date||'').localeCompare(a.date||''));
  return '<div class="head"><div><h1>Feiras</h1><p>Prepara os custos e as quantidades, leva o stock e vende com a caixa. O que sobra conta como quebra.</p></div><div class="row"><button class="btn pri" data-act="newFair">Nova feira</button></div></div>'+
    (list.length ? '<div class="cards">'+list.map(f=>{ const s=FSTATUS[f.status]; const profit=f.status==='plano'?null:fairNet(f)-fairTarget(f);
      return '<button class="rc" data-act="openFair" data-id="'+f.id+'" style="--c:'+(f.status==='aberta'?'var(--ok)':'var(--must)')+'"><div class="row between" style="width:100%"><h3>'+esc(f.name)+'</h3><span class="tag '+s[1]+'">'+s[0]+'</span></div>'+
        '<div class="small muted">'+fmtDate(f.date)+(f.location?' · '+esc(f.location):'')+'</div>'+
        '<div class="kv num"><span>Custos fixos</span><b>'+eur(fairFixed(f))+'</b>'+(f.status==='plano'?'<span>Cookies planeadas</span><b>'+Object.values(f.plan).reduce((a,b)=>a+b,0)+'</b>':'<span>Faturação</span><b>'+eur(fairRevenue(f))+'</b><span>Lucro</span><b style="color:'+(profit<0?'var(--bad)':'var(--ok)')+'">'+eur(profit)+'</b>')+'</div></button>'; }).join('')+'</div>'
    : '<div class="empty"><b>Ainda sem feiras</b>Cria a próxima feira para planear custos e quantidades.</div>');
}
function vFeira(f){
  const s=FSTATUS[f.status]; const editable=f.status==='plano';
  const list = editable ? activeRecipes() : S.recipes.filter(r=>f.loaded[r.id]);
  const sold=fairSoldMap(f);
  let html='<div class="head"><div><button class="btn ghost sm" data-act="backFairs" style="margin-bottom:8px">‹ Feiras</button><h1>'+esc(f.name)+'</h1><p>'+fmtDate(f.date)+(f.location?' · '+esc(f.location):'')+' · <span class="tag '+s[1]+'">'+s[0]+'</span></p></div>'+
    '<div class="row">'+(f.status!=='fechada'?'<button class="btn" data-act="editFair" data-id="'+f.id+'">Editar</button>':'')+
    (f.status==='plano'?'<button class="btn pri" data-act="loadFair" data-id="'+f.id+'">Carregar stock e abrir caixa</button>':'')+
    (f.status==='aberta'?'<button class="btn pri" data-act="openPos" data-id="'+f.id+'">Abrir caixa</button><button class="btn" data-act="closeFair" data-id="'+f.id+'">Fechar feira</button>':'')+'</div></div>';

  const costs='<div class="panel"><h2>Custos da feira</h2><div class="fields">'+FAIR_COSTS.map(([k,l])=>'<label class="f">'+l+' (€)<input inputmode="decimal" data-fcost="'+k+'" data-id="'+f.id+'" value="'+(f.costs[k]?fmtN(f.costs[k],2).replace(/\s/g,''):'')+'" placeholder="0"'+(f.status==='fechada'?' disabled':'')+'></label>').join('')+'</div><p class="small muted" style="margin-bottom:0">Total: <b class="num">'+eur(fairFixed(f))+'</b></p></div>';

  if (editable){
    const tq=Object.values(f.plan).reduce((a,b)=>a+(b||0),0); const pc=fairPlanCost(f), pr=fairPlanRevenue(f); const target=fairFixed(f)+pc; const avg=tq?pr/tq:0;
    html+='<div class="grid g2" style="align-items:start">'+costs+
      '<div class="panel"><h2>Contas do plano</h2><div class="rl"><span>Cookies a levar</span><b class="num">'+tq+'</b></div><div class="rl"><span>Custo das cookies</span><span class="num">'+eur(pc)+'</span></div><div class="rl"><span>Custos fixos</span><span class="num">'+eur(fairFixed(f))+'</span></div>'+
      '<div class="rl tot"><span>Para cobrir</span><span class="num">'+eur(target)+'</span></div><div class="rl"><span>Break-even</span><b class="num">'+(avg?Math.ceil(target/avg)+' cookies':'—')+'</b></div><div class="rl"><span>Se venderes tudo</span><b class="num">'+eur(pr)+' · lucro '+eur(pr-target)+'</b></div></div></div>'+
      '<div class="panel"><h2>Quantidades a levar</h2><p class="small muted" style="margin-top:0">Ao carregar, as cookies saem do stock. Se faltarem, a diferença é registada como produzida na hora.</p>'+
      list.map(r=>{const k=st(r.id); return '<div class="flav-row"><span class="swatch" style="background:'+esc(r.color)+'"></span><span class="grow">'+esc(r.name)+'<span class="small muted"> · '+eur(n(r.price))+' · tens '+k.qty+' em stock</span></span><input inputmode="numeric" data-fplan="'+r.id+'" data-id="'+f.id+'" value="'+(f.plan[r.id]||'')+'" placeholder="0" style="width:84px;text-align:center"></div>';}).join('')+'</div>';
  } else {
    html+='<div class="grid g2" style="align-items:start">'+costs+fairSummary(f)+'</div>'+
      '<div class="panel"><h2>Por sabor</h2><div class="tw"><table><thead><tr><th>Sabor</th><th class="r">Levadas</th><th class="r">Vendidas</th><th class="r">'+(f.status==='fechada'?'Sobras':'Restam')+'</th><th class="r">Faturação</th></tr></thead><tbody>'+
      list.map(r=>{const L=f.loaded[r.id]||0, V=sold[r.id]||0; return '<tr><td><span class="swatch" style="background:'+esc(r.color)+'"></span>'+esc(r.name)+'</td><td class="r num">'+L+'</td><td class="r num"><b>'+V+'</b></td><td class="r num">'+(L-V)+'</td><td class="r num">'+eur(f.sales.reduce((s,x)=>s+x.items.filter(i=>i.kind==='cookie'&&i.rid===r.id).reduce((a,i)=>a+i.qty*i.price,0),0))+'</td></tr>';}).join('')+
      '</tbody></table></div></div>';
  }
  html+='<div class="row" style="margin-top:16px"><button class="btn ghost danger" data-act="delFair" data-id="'+f.id+'">Apagar feira</button></div>';
  return html;
}
function fairSummary(f){
  const rev=fairRevenue(f), fees=fairFees(f), goods=fairLoadedCost(f)+fairBoxMat(f), fx=fairFixed(f); const net=rev-fees-goods-fx;
  const sold=fairSoldMap(f); let leftCost=0; for(const rid in f.loaded){ leftCost+=Math.max(0,(f.loaded[rid]||0)-(sold[rid]||0))*(f.unitCost[rid]||0); }
  return '<div class="panel"><h2>Resultado</h2><div class="rl"><span>Faturação ('+f.sales.length+' vendas)</span><span class="num">'+eur(rev)+'</span></div>'+
    '<div class="rl minus sub"><span>Cookies levadas</span><span class="num">'+eur(goods)+'</span></div>'+
    (leftCost?'<div class="rl sub"><span>das quais '+(f.status==='fechada'?'sobras (quebra)':'ainda por vender')+'</span><span class="num">'+eur(leftCost)+'</span></div>':'')+
    '<div class="rl minus sub"><span>Custos fixos</span><span class="num">'+eur(fx)+'</span></div><div class="rl minus sub"><span>Comissões</span><span class="num">'+eur(fees)+'</span></div>'+
    '<div class="rl tot"><span>Lucro</span><span class="num" style="color:'+(net<0?'var(--bad)':'var(--ok)')+'">'+eur(net)+'</span></div>'+
    (()=>{const pm=PAY.map(([k,l])=>{const t=f.sales.filter(s=>s.method===k).reduce((a,s)=>a+s.total,0); return t?l+' '+eur(t):'';}).filter(Boolean); return pm.length?'<div class="small muted">Por método: '+pm.join(' · ')+'</div>':'';})()+'</div>';
}
function fairModal(f){
  const isNew=!f; f=f||{name:'',date:today(),location:'',costs:{}};
  openModal(isNew?'Nova feira':'Editar feira', '<div class="fields"><label class="f">Nome<input id="f_name" value="'+esc(f.name)+'" placeholder="Ex.: Feira de Natal do Barreiro"></label><label class="f">Data<input id="f_date" type="date" value="'+esc(f.date)+'"></label><label class="f">Local<input id="f_loc" value="'+esc(f.location||'')+'"></label></div>'+
    (isNew?'<h3 style="margin:16px 0 8px">Custos previstos</h3><div class="fields">'+FAIR_COSTS.map(([k,l])=>'<label class="f">'+l+' (€)<input inputmode="decimal" id="fc_'+k+'" placeholder="0"></label>').join('')+'</div>':''), {
    saveLabel:isNew?'Criar feira':'Guardar',
    onSave(){ const name=val('f_name').trim(); if(!name){toast('Dá um nome à feira.',true);return;}
      if(isNew){ const o={id:uid(),name,date:val('f_date'),location:val('f_loc'),status:'plano',costs:{},plan:{},loaded:{},unitCost:{},unitPrice:{},sales:[]}; FAIR_COSTS.forEach(([k])=>o.costs[k]=n(val('fc_'+k))); S.fairs.push(o); ui.fairId=o.id; }
      else Object.assign(f,{name,date:val('f_date'),location:val('f_loc')});
      closeModal(); commit(); }
  });
}
async function loadFair(f){
  const plan=Object.entries(f.plan).filter(([,q])=>q>0).map(([rid,q])=>[R(rid),q]).filter(([r])=>r);
  if(!plan.length){ toast('Indica as quantidades a levar.',true); return; }
  const rows=plan.map(([r,q])=>{ const fs=Math.min(Math.max(stq(r.id),0),q); return {r,q,fs,fresh:q-fs}; });
  const ok=await ask('Carregar stock para a feira','<div class="tw"><table><thead><tr><th>Sabor</th><th class="r">Leva</th><th class="r">Do stock</th><th class="r">Na hora</th></tr></thead><tbody>'+rows.map(x=>'<tr><td>'+esc(x.r.name)+'</td><td class="r"><b>'+x.q+'</b></td><td class="r">'+x.fs+'</td><td class="r">'+x.fresh+'</td></tr>').join('')+'</tbody></table></div>'+(rows.some(x=>!(n(x.r.price)>0))?'<p class="small" style="color:var(--bad)">Sem preço de venda: <b>'+rows.filter(x=>!(n(x.r.price)>0)).map(x=>esc(x.r.name)).join(', ')+'</b>. Define-o em Receitas antes de carregar.</p>':'')+'<p class="small muted">“Na hora” são cookies cozidas para a feira sem passarem pelo stock. Depois disto a caixa fica aberta.</p>','Carregar e abrir');
  if(!ok) return;
  for(const x of rows){ st(x.r.id).qty-=x.fs; if(x.fresh) consumeIngredients(x.r,x.fresh); consumePackaging(x.r,x.q);
    f.loaded[x.r.id]=x.q; f.unitCost[x.r.id]=costOf(x.r).total; f.unitPrice[x.r.id]=n(x.r.price);
    if (x.fresh) mov({type:'producao',fairId:f.id,recipeId:x.r.id,qty:x.fresh,note:'Feitas na hora · '+f.name});
    mov({type:'feira',fairId:f.id,freshLogged:true,recipeId:x.r.id,qty:-x.q,note:f.name+(x.fresh?' · '+x.fresh+' feitas na hora':'')}); }
  f.boxPrice=n(S.settings.boxPrice); f.boxContents=boxFlavors().map(r=>r.id).filter(id=>f.loaded[id]);
  f.status='aberta'; f.openedAt=nowISO(); S.posFairId=f.id; ui.cart=[];
  save(); location.hash='caixa'; render();
}
async function closeFair(f){
  const sold=fairSoldMap(f); const left=Object.keys(f.loaded).map(rid=>[rid,Math.max(0,f.loaded[rid]-(sold[rid]||0))]).filter(([,q])=>q>0);
  const ok=await ask('Fechar '+f.name+'?', left.length?'Sobram <b>'+left.reduce((a,[,q])=>a+q,0)+' cookies</b>, que ficam registadas como quebra:<br>'+left.map(([rid,q])=>esc(R(rid)?.name||'?')+' · '+q).join('<br>'):'Vendeste tudo. 🎉','Fechar feira');
  if(!ok) return;
  for(const [rid,q] of left) mov({type:'quebra',fairId:f.id,recipeId:rid,qty:-q,reason:'Sobra de feira',fair:true,note:'Sobra · '+f.name,cost:q*(f.unitCost[rid]||0)});
  f.status='fechada'; f.closedAt=nowISO(); if(S.posFairId===f.id) S.posFairId=null; ui.cart=[];
  ui.fairId=f.id; save(); location.hash='feiras'; render(); toast('Feira fechada');
}

/* ===================== Caixa (POS) ===================== */
function posFair(){ const f=F(S.posFairId); return f&&f.status==='aberta'?f:null; }
function cartUse(){ const m={}; for(const c of ui.cart){ if(c.kind==='cookie') m[c.rid]=(m[c.rid]||0)+c.qty; else for(const rid of c.contents) m[rid]=(m[rid]||0)+c.qty; } return m; }
function remaining(f,rid){ const s=fairSoldMap(f), c=cartUse(); return (f.loaded[rid]||0)-(s[rid]||0)-(c[rid]||0); }
const cartTotal = () => ui.cart.reduce((s,c)=>s+c.qty*c.price,0);
function vCaixa(){
  const f=posFair();
  if(!f) return '<div class="empty" style="margin-top:40px"><b>Não há nenhuma feira aberta</b>Prepara uma feira e carrega o stock para abrir a caixa.<div style="margin-top:12px"><button class="btn pri" data-act="posExit">Ir para Feiras</button></div></div>';
  const target=fairTarget(f), net=fairNet(f), prog=target>0?Math.min(1,Math.max(0,net/target)):1, rest=target-net;
  const lq=fairLoadedQty(f); const avg=lq?Object.keys(f.loaded).reduce((s,r)=>s+f.loaded[r]*(f.unitPrice[r]||0),0)/lq:0;
  const recipes=S.recipes.filter(r=>f.loaded[r.id]);
  const canBox = f.boxPrice>0 && f.boxContents && f.boxContents.length && f.boxContents.every(rid=>remaining(f,rid)>0);
  const tot=cartTotal(); const rec=n(ui.received);
  return '<div class="pos-top"><button class="btn" data-act="posExit">‹ Sair</button><div><h1>'+esc(f.name)+'</h1><div class="small muted">'+f.sales.length+' vendas · '+eur(fairRevenue(f))+' faturado</div></div></div>'+
    '<div class="be"><div class="row between"><div><div class="small muted">'+(rest>0?'Falta para o break-even':'Break-even atingido · lucro')+'</div><div class="big num" style="color:'+(rest>0?'var(--ink)':'var(--ok)')+'">'+eur(Math.abs(rest))+'</div></div>'+
      '<div style="text-align:right"><div class="small muted">'+(rest>0&&avg?'≈ '+Math.ceil(rest/avg)+' cookies':'')+'</div><div class="small muted">objetivo '+eur(target)+'</div></div></div>'+
      '<div class="bar'+(rest<=0?' done':'')+'" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+Math.round(prog*100)+'"><i style="width:'+(prog*100)+'%"></i></div></div>'+
    '<div class="pos-grid"><div>'+
      '<div class="scan"><input id="scan" placeholder="Ler código ou escrever (ex.: NUT)" autocomplete="off" aria-label="Código do produto"><span class="small muted">Enter para adicionar</span></div>'+
      '<div class="tiles">'+recipes.map(r=>{const left=remaining(f,r.id); return '<button class="tile" style="--c:'+esc(r.color)+'" data-act="posAdd" data-id="'+r.id+'"'+(left>0?'':' disabled')+'><b>'+esc(r.name)+'</b><div class="meta"><span>'+left+' restam</span><strong class="num">'+eur(f.unitPrice[r.id]||0)+'</strong></div></button>';}).join('')+
      (f.boxPrice>0?'<button class="tile box" data-act="posBox"'+(canBox?'':' disabled')+'><b>Caixa degustação</b><div class="meta"><span>'+f.boxContents.length+' sabores</span><strong class="num">'+eur(f.boxPrice)+'</strong></div></button>':'')+'</div>'+
      (f.sales.length?'<div class="panel" style="margin-top:16px"><div class="row between"><h2>Últimas vendas</h2><button class="btn sm ghost danger" data-act="posUndo">Anular última</button></div><div class="list">'+f.sales.slice(-6).reverse().map(s=>'<div class="li"><span class="small muted num">'+fmtTime(s.time)+'</span><div class="grow small">'+s.items.map(i=>i.qty+'× '+(i.kind==='box'?'Caixa':esc(R(i.rid)?.name||'?'))).join(', ')+'</div><span class="tag">'+(PAY.find(p=>p[0]===s.method)?.[1]||'')+'</span><b class="num">'+eur(s.total)+'</b></div>').join('')+'</div></div>':'')+
    '</div>'+
    '<aside class="cart"><div class="row between"><h2>Venda atual</h2>'+(ui.cart.length?'<button class="btn sm ghost" data-act="posClear">Limpar</button>':'')+'</div>'+
      (ui.cart.length? ui.cart.map((c,i)=>'<div class="cl"><div class="grow"><b>'+(c.kind==='box'?'Caixa degustação':esc(R(c.rid)?.name||'?'))+'</b><div class="small muted num">'+eur(c.price)+'</div></div><span class="stepper"><button data-act="posDec" data-i="'+i+'" aria-label="Menos">−</button><input value="'+c.qty+'" readonly tabindex="-1" aria-label="Quantidade"><button data-act="posInc" data-i="'+i+'" aria-label="Mais">+</button></span><b class="num" style="min-width:64px;text-align:right">'+eur(c.qty*c.price)+'</b></div>').join('') : '<p class="muted small">Toca num sabor para adicionar.</p>')+
      '<div class="total"><span style="font-size:18px;font-family:var(--ui);font-weight:600">Total</span><span class="num">'+eur(tot)+'</span></div>'+
      '<div class="pay">'+[['dinheiro','Dinheiro'],['mbway','MB Way'],['cartao','Cartão']].map(([k,l])=>'<button data-act="posPay" data-k="'+k+'" aria-pressed="'+(ui.pay===k)+'">'+l+'</button>').join('')+'</div>'+
      (ui.pay==='dinheiro'?'<label class="f">Recebido (€)<input id="recv" inputmode="decimal" value="'+esc(ui.received)+'" placeholder="0,00"></label><div class="quick">'+['exato',5,10,20,50].map(v=>'<button class="btn sm" data-act="posQuick" data-v="'+v+'">'+(v==='exato'?'Exato':v+' €')+'</button>').join('')+'</div>'+
        '<div class="change" id="chg"><span>Troco</span><span class="num">'+(rec>=tot&&tot>0?eur(rec-tot):'—')+'</span></div>':'')+
      '<button class="btn pri" style="width:100%;margin-top:12px;min-height:54px;font-size:18px" data-act="posSale"'+(ui.cart.length?'':' disabled')+'>Concluir venda</button>'+
    '</aside></div>'+
    (ui.cart.length?'<div class="posbar"><span>'+ui.cart.reduce((s,c)=>s+c.qty,0)+' item(s) · <b class="num">'+eur(tot)+'</b></span><button class="btn yel" data-act="posGoCart">Pagamento</button></div>':'');
}
function posAddRecipe(rid){
  const f=posFair(); if(!f) return; const r=R(rid); if(!r||!f.loaded[rid]) { toast('Esse sabor não foi trazido para esta feira.',true); return; }
  if(remaining(f,rid)<=0){ toast('Já não há '+r.name+'.',true); return; }
  const ex=ui.cart.find(c=>c.kind==='cookie'&&c.rid===rid); if(ex) ex.qty++; else ui.cart.push({kind:'cookie',rid,qty:1,price:f.unitPrice[rid]||0});
  renderMain();
}
function posAddBox(){
  const f=posFair(); if(!f) return;
  if(!f.boxContents.every(rid=>remaining(f,rid)>0)){ toast('Faltam sabores para montar uma caixa.',true); return; }
  const ex=ui.cart.find(c=>c.kind==='box'); if(ex) ex.qty++; else ui.cart.push({kind:'box',qty:1,price:f.boxPrice,contents:f.boxContents.slice()});
  renderMain();
}
function posSale(){
  const f=posFair(); if(!f||!ui.cart.length) return;
  const tot=cartTotal();
  if(ui.pay==='dinheiro' && ui.received!=='' && n(ui.received)<tot){ toast('O valor recebido é menor que o total.',true); return; }
  const items=ui.cart.map(c=>c.kind==='box'?{kind:'box',qty:c.qty,price:c.price,contents:c.contents}:{kind:'cookie',rid:c.rid,qty:c.qty,price:c.price});
  const bx=items.filter(i=>i.kind==='box').reduce((s,i)=>s+i.qty,0); if(bx) consumeList(S.settings.boxMaterials,bx);
  f.sales.push({id:uid(),time:nowISO(),items,total:tot,method:ui.pay,received:ui.pay==='dinheiro'&&ui.received!==''?n(ui.received):null});
  ui.cart=[]; ui.received=''; save(); renderMain(); toast('Venda registada · '+eur(tot));
}

/* ===================== Definições ===================== */
function matList(list){ return list.length? list.map(m=>{const i=I(m.ingId); return i? esc(i.name)+' × '+fmtN(m.qty,2):'';}).filter(Boolean).join(', ') : 'nenhum'; }
function vDefinicoes(){
  const s=S.settings;
  const inp=(k,v)=>'<input inputmode="decimal" data-set="'+k+'" value="'+(v?fmtN(v,2).replace(/\s/g,''):'')+'" placeholder="0">';
  return '<div class="head"><div><h1>Definições</h1><p>Preços fixos, custos de material, comissões e os teus dados.</p></div></div>'+
    '<div class="grid g2" style="align-items:start"><div class="stack">'+
      '<div class="panel"><h2>Caixa degustação</h2><div class="fields"><label class="f">Preço da caixa (€)'+inp('boxPrice',s.boxPrice)+'</label></div>'+
        '<p class="small muted">Leva uma de cada sabor não sazonal: <b>'+boxFlavors().map(r=>esc(r.name)).join(', ')+'</b> ('+boxFlavors().length+' cookies, custo '+eur(boxFlavors().reduce((a,r)=>a+costOf(r).total,0)+matCost(s.boxMaterials))+').</p>'+
        '<div class="row between"><span class="small">Material por caixa: <b>'+matList(s.boxMaterials)+'</b> · '+eur(matCost(s.boxMaterials))+'</span><button class="btn sm" data-act="editMats" data-k="boxMaterials">Editar</button></div></div>'+
      '<div class="panel"><h2>Envios online</h2><div class="fields"><label class="f">Portes cobrados (€)'+inp('shippingCharged',s.shippingCharged)+'</label><label class="f">Custo DPD (€)'+inp('shippingCost',s.shippingCost)+'</label></div>'+
        '<div class="row between" style="margin-top:12px"><span class="small">Material por encomenda: <b>'+matList(s.onlineMaterials)+'</b> · '+eur(matCost(s.onlineMaterials))+'</span><button class="btn sm" data-act="editMats" data-k="onlineMaterials">Editar</button></div></div>'+
      '<div class="panel"><h2>Cálculo do PVP</h2><p class="small muted" style="margin-top:0">PVP recomendado = fator × (ingredientes + custos variáveis + mão de obra) + embalagem. As percentagens são calculadas sobre o custo dos ingredientes.</p><div class="fields">'+
        '<label class="f">Custos variáveis (% dos ingredientes)<input inputmode="decimal" data-set="varCostPct" value="'+fmtN(n(s.varCostPct),2).replace(/\s/g,'')+'"></label>'+
        '<label class="f">Mão de obra (% dos ingredientes)<input inputmode="decimal" data-set="laborPct" value="'+fmtN(n(s.laborPct),2).replace(/\s/g,'')+'"></label>'+
        '<label class="f">Fator multiplicador<input inputmode="decimal" data-set="pvpFactor" value="'+fmtN(s.pvpFactor==null?2:n(s.pvpFactor),2).replace(/\s/g,'')+'"></label></div></div>'+
      '<div class="panel"><h2>Comissões de pagamento</h2><p class="small muted" style="margin-top:0">Percentagem cobrada em cada método (ex.: terminal de cartão).</p><div class="fields">'+PAY.map(([k,l])=>'<label class="f">'+l+' (%)<input inputmode="decimal" data-fee="'+k+'" value="'+(s.fees[k]?fmtN(s.fees[k],2).replace(/\s/g,''):'')+'" placeholder="0"></label>').join('')+'</div></div>'+
    '</div><div class="stack">'+
      '<div class="panel"><div class="row between"><h2>Custos fixos mensais</h2><button class="btn sm" data-act="addFixed">Adicionar</button></div>'+
        (S.fixedCosts.length?'<div class="list">'+S.fixedCosts.map(c=>'<div class="li"><span class="grow">'+esc(c.name)+'</span><b class="num">'+eur(c.monthly)+'</b><button class="btn sm ghost danger" data-act="delFixed" data-id="'+c.id+'" aria-label="Remover">✕</button></div>').join('')+'</div><p class="small muted">Total: <b>'+eur(S.fixedCosts.reduce((a,c)=>a+n(c.monthly),0))+'</b> por mês</p>':'<p class="small muted">Eletricidade e gás do forno, domínio do site, contabilista, anúncios… Entram no lucro líquido do mês.</p>')+'</div>'+
      '<div class="panel"><h2>Os teus dados</h2><p class="small muted" style="margin-top:0">Ficam no Firebase e sincronizam entre o computador e o telemóvel. Sem rede, o que fizeres fica guardado no dispositivo e sobe quando a ligação voltar. Exporta um backup de vez em quando.</p>'+
        '<p class="small">Sessão: <b>'+esc(auth.currentUser?.email||'')+'</b> · <span class="sync"></span></p>'+
        '<div class="row"><button class="btn yel" data-act="exportData">Exportar JSON</button><button class="btn" data-act="importData">Importar JSON</button><button class="btn ghost" data-act="logout">Terminar sessão</button><input type="file" id="importFile" accept="application/json,.json" hidden></div>'+
        '<p class="small muted">'+S.ingredients.length+' ingredientes · '+S.recipes.length+' receitas · '+S.orders.length+' encomendas · '+S.customers.length+' clientes · '+S.fairs.length+' feiras</p>'+
        '<hr class="sep"><button class="btn ghost danger" data-act="resetData">Apagar todos os dados</button></div>'+
      '<div class="panel"><h2>Aparência</h2><div class="seg">'+[['auto','Automático'],['light','Claro'],['dark','Escuro']].map(([k,l])=>'<button data-act="theme" data-k="'+k+'" aria-pressed="'+(s.theme===k)+'">'+l+'</button>').join('')+'</div></div>'+
    '</div></div>';
}
function matsModal(key){
  const list=S.settings[key];
  if(!S.ingredients.some(i=>i.kind==='embalagem')){ toast('Cria primeiro materiais do tipo Embalagem em Ingredientes.',true); return; }
  openModal(key==='boxMaterials'?'Material por caixa degustação':'Material por encomenda online', '<div id="r_pack">'+list.map(it=>dynRow('pack',it)).join('')+'</div><button type="button" class="btn sm" data-add="pack">Adicionar material</button>', {
    onMount(m){ m.addEventListener('click',e=>{ const a=e.target.closest('[data-add]'); if(a){ m.querySelector('#r_pack').insertAdjacentHTML('beforeend',dynRow('pack')); } const d=e.target.closest('.d-del'); if(d) d.parentNode.remove(); });
      m.addEventListener('change',e=>{ if(e.target.classList.contains('d-ing')) e.target.parentNode.querySelector('.u').textContent=e.target.selectedOptions[0]?.dataset.u||''; }); },
    onSave(){ S.settings[key]=[...modal.querySelectorAll('#r_pack .dyn-row')].map(r=>({ingId:r.querySelector('.d-ing').value,qty:n(r.querySelector('.d-qty').value)})).filter(x=>x.qty>0); closeModal(); commit(); toast('Material guardado'); }
  });
}
function exportData(){
  const json=JSON.stringify(S,null,2); const name='ohmycookie-backup-'+today()+'.json';
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([json],{type:'application/json'})); a.download=name;
  document.body.appendChild(a); a.click(); setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); },1000);
  toast('Backup exportado');
}
function importFile(file){
  const rd=new FileReader();
  rd.onload=async ()=>{ let d; try{ d=JSON.parse(rd.result); }catch(e){ toast('Esse ficheiro não é um JSON válido.',true); return; }
    if(!d||!Array.isArray(d.recipes)||!Array.isArray(d.ingredients)){ toast('Esse JSON não é um backup da Oh My Cookie.',true); return; }
    const ok=await ask('Importar backup?','Todos os dados na cloud são substituídos por <b>'+d.recipes.length+' receitas, '+(d.orders||[]).length+' encomendas e '+(d.customers||[]).length+' clientes</b>.','Importar');
    if(!ok) return; S=migrate(d);
    const want=S.stock||{}; const have=ledgerStock();
    for (const rid in want){ const diff=(Number(want[rid].qty)||0)-(have[rid]||0); if(diff) mov({type:'ajuste',recipeId:rid,qty:diff,note:'Acerto ao importar backup'}); }
    applyTheme(); commit(); toast('Backup importado'); };
  rd.readAsText(file);
}
function applyTheme(){ const t=S.settings.theme; if(t==='light'||t==='dark') document.documentElement.dataset.theme=t; else delete document.documentElement.dataset.theme; }

/* ===================== Render & router ===================== */
const VIEWS = { inicio:vInicio, producao:vProducao, estatisticas:vEstatisticas, ingredientes:vIngredientes, receitas:vReceitas, stock:vStock, encomendas:vEncomendas, clientes:vClientes, feiras:vFeiras, definicoes:vDefinicoes, caixa:vCaixa };
function renderMain(){
  if (S) recalcStock();
  const main=document.getElementById('main');
  const scanFocused = document.activeElement && document.activeElement.id==='scan';
  main.innerHTML = (VIEWS[ui.view]||vInicio)();
  if (ui.view==='producao' && ui.prodFocus){ const el=document.querySelector('[data-pq="'+ui.prodFocus+'"]'); ui.prodFocus=null; if(el){ el.focus(); el.scrollIntoView({block:'center'}); } }
  if (ui.view==='estatisticas' && document.getElementById('sim_out')) simUpdate();
  if (ui.view==='caixa'){ const sc=document.getElementById('scan'); if(sc && (scanFocused || matchMedia('(pointer:fine)').matches)) sc.focus({preventScroll:true}); }
}
function render(){ if(!S) return; recalcStock(); document.body.classList.toggle('pos', ui.view==='caixa'); renderNav(); renderMain(); syncStatus(); }
function route(){
  if (!S) return;
  const h=(location.hash||'').replace('#','');
  const v = VIEWS[h] ? h : 'inicio';
  if (v!=='feiras' && ui.view==='feiras' && v!=='caixa') ui.fairId=null;
  ui.view=v; render(); window.scrollTo(0,0);
}

/* ===================== Eventos ===================== */
const ACT = {
  closeModal, modalSave(){ if(modalSave) modalSave(); },
  month(el){ ui.month=shiftMonth(ui.month,n(el.dataset.d)); renderMain(); },
  newOrder(){ if(!activeRecipes().length){ toast('Cria primeiro um sabor.',true); return; } orderModal(); },
  editOrder(el){ const o=S.orders.find(x=>x.id===el.dataset.id); if(o) orderModal(o); },
  async delOrder(el){ const o=S.orders.find(x=>x.id===el.dataset.id); if(!o) return;
    const ok=await ask('Apagar encomenda #'+o.number+'?', o.stockDone?'As cookies já saíram do stock e <b>não</b> são devolvidas. Para as devolver, muda o estado para Cancelada.':'Não é possível desfazer.','Apagar'); if(!ok) return;
    S.orders=S.orders.filter(x=>x!==o); closeModal(); commit(); toast('Encomenda apagada'); },
  filterUnpaid(){ ui.orderFilter='pagar'; },
  orderFilter(el){ ui.orderFilter=el.dataset.k; renderMain(); },
  goProduce(el){ ui.prodFocus=el.dataset.id; location.hash='producao'; }, adjustStock(el){ adjustModal(el.dataset.id); }, breakage(el){ breakModal(el.dataset.id); },
  purchase(el){ const i=I(el.dataset.id); if(i) purchaseModal(i); },
  newIng(){ ingModal(); }, editIng(el){ const i=I(el.dataset.id); if(i) ingModal(i); },
  async delIng(el){ const i=I(el.dataset.id); const used=S.recipes.filter(r=>cur(r).items.concat(cur(r).packaging||[]).some(x=>x.ingId===i.id));
    const ok=await ask('Apagar '+i.name+'?', used.length?'Está a ser usado em: <b>'+used.map(r=>esc(r.name)).join(', ')+'</b>. Essas receitas deixam de contar este custo.':'O histórico de compras também é apagado.','Apagar'); if(!ok) return;
    S.ingredients=S.ingredients.filter(x=>x!==i); closeModal(); commit(); toast('Ingrediente apagado'); },
  delPurchase(el){ const i=I(el.dataset.ing); i.purchases=i.purchases.filter(p=>p.id!==el.dataset.id); save(); ingModal(i); toast('Compra apagada (o stock não foi alterado)'); },
  ingKind(el){ ui.ingKind=el.dataset.k; renderMain(); },
  ingSort(el){ const k=el.dataset.k; const so=ui.ingSort||{k:'name',dir:1}; ui.ingSort = so.k===k ? {k,dir:-so.dir} : {k,dir:(k==='date'||k==='price')?-1:1}; renderMain(); },
  newRecipe(){ recipeModal(); }, editRecipe(el){ const r=R(el.dataset.id); if(r) recipeModal(r); },
  async delRecipe(el){ const r=R(el.dataset.id); const ok=await ask('Apagar '+r.name+'?','Se só deixou de o vender, é melhor desmarcar “Ativo” para manter o histórico.','Apagar'); if(!ok) return;
    S.recipes=S.recipes.filter(x=>x!==r); delete S.stock[r.id]; closeModal(); commit(); toast('Sabor apagado'); },
  newCust(){ custModal(); }, editCust(el){ const c=C(el.dataset.id); if(c) custModal(c); },
  async delCust(el){ const c=C(el.dataset.id); const ok=await ask('Apagar '+c.name+'?','As encomendas mantêm-se, mas ficam sem cliente.','Apagar'); if(!ok) return; S.customers=S.customers.filter(x=>x!==c); closeModal(); commit(); },
  newFair(){ fairModal(); }, editFair(el){ fairModal(F(el.dataset.id)); },
  openFair(el){ ui.fairId=el.dataset.id; renderMain(); window.scrollTo(0,0); },
  backFairs(){ ui.fairId=null; renderMain(); },
  loadFair(el){ loadFair(F(el.dataset.id)); },
  openPos(el){ S.posFairId=el.dataset.id; save(); location.hash='caixa'; },
  closeFair(el){ closeFair(F(el.dataset.id)); },
  async delFair(el){ const f=F(el.dataset.id); if(!f) return;
    const lq=fairLoadedQty(f);
    const ok=await ask('Apagar '+f.name+'?','A feira, as vendas e os movimentos de stock dela são apagados e deixam de contar nas estatísticas.'+
      (lq?'<label class="check" style="margin-top:14px"><input type="checkbox" id="df_back" checked> Devolver ao stock as '+lq+' cookies que levaste</label>':''),'Apagar feira');
    if(!ok) return;
    const back = lq && askD.querySelector('#df_back')?.checked;
    if (back) for (const rid in f.loaded) st(rid).qty += f.loaded[rid]||0;
    const ofFair = m => m.fairId===f.id || (m.type==='feira' && (m.note||'').startsWith(f.name)) || (m.fair && m.note==='Sobra · '+f.name);
    // sem devolver: as cookies continuam fora do stock, por isso só saem as sobras (estatísticas)
    S.movements = S.movements.filter(m => !(ofFair(m) && (back || m.type==='quebra')));
    S.fairs=S.fairs.filter(x=>x!==f); if(S.posFairId===f.id) S.posFairId=null; ui.fairId=null; commit(); toast('Feira apagada'); },
  posAdd(el){ posAddRecipe(el.dataset.id); }, posBox(){ posAddBox(); },
  posInc(el){ const c=ui.cart[+el.dataset.i]; const f=posFair(); if(!c||!f) return;
    if(c.kind==='box'){ if(!c.contents.every(r=>remaining(f,r)>0)){ toast('Faltam sabores para outra caixa.',true); return; } } else if(remaining(f,c.rid)<=0){ toast('Já não há mais.',true); return; }
    c.qty++; renderMain(); },
  posDec(el){ const i=+el.dataset.i; const c=ui.cart[i]; if(!c) return; c.qty--; if(c.qty<=0) ui.cart.splice(i,1); renderMain(); },
  posClear(){ ui.cart=[]; ui.received=''; renderMain(); },
  posPay(el){ ui.pay=el.dataset.k; renderMain(); },
  posQuick(el){ ui.received = el.dataset.v==='exato' ? fmtN(cartTotal(),2).replace(/\s/g,'') : el.dataset.v; renderMain(); },
  posSale(){ posSale(); },
  async posUndo(){ const f=posFair(); if(!f||!f.sales.length) return; const s=f.sales[f.sales.length-1];
    const ok=await ask('Anular a última venda?', eur(s.total)+' · '+s.items.map(i=>i.qty+'× '+(i.kind==='box'?'Caixa':esc(R(i.rid)?.name||'?'))).join(', '),'Anular venda'); if(!ok) return;
    const bx=s.items.filter(i=>i.kind==='box').reduce((a,i)=>a+i.qty,0); if(bx) restoreList(S.settings.boxMaterials,bx);
    f.sales.pop(); save(); renderMain(); toast('Venda anulada'); },
  posGoCart(){ const c=document.querySelector('.cart'); if(c) c.scrollIntoView({behavior:'smooth',block:'start'}); },
  moreNav(){ moreNav(); },
  posExit(){ const f=posFair(); if(f){ ui.fairId=f.id; } location.hash='feiras'; },
  editMats(el){ matsModal(el.dataset.k); },
  prodFill(el){ prodFillFromOrders(); if(el.dataset.go) location.hash='producao'; else renderMain(); },
  prodClear(){ S.prodDraft={qty:{}}; save(); renderMain(); },
  prodRegister(){ prodRegister(); },
  prodPDF(){ prodPDF(); },
  openFairStats(el){ ui.fairId=el.dataset.id; location.hash='feiras'; },
  statsPreset(el){ ui.stats.preset=el.dataset.k; renderMain(); },
  statsTab(el){ ui.stats.tab=el.dataset.k; renderMain(); },
  statsSort(el){ ui.stats.sort=el.dataset.k; renderMain(); },
  applyRec(el){ const f=F(el.dataset.id); if(!f) return; const rec=fairRec(); let c=0; for(const x of rec.rows) if(x.n){ f.plan[x.r.id]=x.sug; c+=x.sug; } ui.fairId=f.id; commit(); location.hash='feiras'; toast('Plano preenchido com '+c+' cookies'); },
  statsGran(el){ ui.stats.gran=el.dataset.k; renderMain(); },
  addFixed(){ openModal('Custo fixo mensal','<div class="fields"><label class="f">Descrição<input id="fx_n" placeholder="Ex.: Eletricidade (parte do forno)"></label><label class="f">Valor por mês (€)<input id="fx_v" inputmode="decimal"></label></div>',{narrow:true,onSave(){ const nm=val('fx_n').trim(); if(!nm){toast('Escreve a descrição.',true);return;} S.fixedCosts.push({id:uid(),name:nm,monthly:n(val('fx_v'))}); closeModal(); commit(); }}); },
  delFixed(el){ S.fixedCosts=S.fixedCosts.filter(c=>c.id!==el.dataset.id); commit(); },
  exportData(){ exportData(); },
  importData(){ document.getElementById('importFile').click(); },
  async resetData(){ const ok=await ask('Apagar todos os dados?','Ingredientes, receitas, stock, encomendas, clientes e feiras são apagados da cloud, em todos os dispositivos. Exporta um backup antes.','Apagar tudo'); if(!ok) return; S=seed(); commit(); toast('Dados apagados'); },
  async logout(){ const ok=await ask('Terminar sessão?','Neste dispositivo vais ter de voltar a entrar com o email e a palavra-passe.','Terminar sessão'); if(ok){ closeModal(); signOut(auth); } },
  theme(el){ S.settings.theme=el.dataset.k; applyTheme(); commit(); }
};
document.addEventListener('click', e=>{
  const el=e.target.closest('[data-act]'); if(!el) return;
  const fn=ACT[el.dataset.act]; if(!fn) return;
  if (el.tagName!=='A' || el.getAttribute('href')==='#') e.preventDefault();
  fn(el,e);
});
document.addEventListener('input', e=>{
  const t=e.target;
  if (t.dataset.input){ ui[t.dataset.input]=t.value; renderMain(); const el=document.querySelector('[data-input="'+t.dataset.input+'"]'); if(el){ el.focus(); el.setSelectionRange(el.value.length,el.value.length); } return; }
  if (t.dataset.sim){ simUpdate(); return; }
  if (t.id==='recv'){ ui.received=t.value; const tot=cartTotal(), r=n(t.value); const c=document.querySelector('#chg .num'); if(c) c.textContent = r>=tot&&tot>0 ? eur(r-tot) : '—'; }
});
function softRender(){ // guarda e volta a desenhar sem perder o campo onde o foco foi parar
  save();
  setTimeout(()=>{ const a=document.activeElement; let sel=null;
    if (a && a.dataset){ for (const k of ['fplan','fcost','set','fee','pq']) if (a.dataset[k]!==undefined){ sel='[data-'+k+'="'+a.dataset[k]+'"]'; break; } }
    renderMain(); if (sel){ const e=document.querySelector(sel); if(e){ e.focus(); try{ e.select(); }catch(_){} } } },0);
}
document.addEventListener('change', e=>{
  const t=e.target;
  if (t.dataset.set){ S.settings[t.dataset.set]=n(t.value); softRender(); return; }
  if (t.dataset.fee){ S.settings.fees[t.dataset.fee]=n(t.value); save(); return; }
  if (t.dataset.fcost){ const f=F(t.dataset.id); f.costs[t.dataset.fcost]=n(t.value); softRender(); return; }
  if (t.dataset.fplan){ const f=F(t.dataset.id); f.plan[t.dataset.fplan]=Math.max(0,Math.round(n(t.value))); softRender(); return; }
  if (t.dataset.sim){ simUpdate(); return; }
  if (t.dataset.pq){ const d=prodDraft(); d.qty[t.dataset.pq]=Math.max(0,Math.round(n(t.value))); softRender(); return; }
  if (t.dataset.srange){ ui.stats.preset='custom'; ui.stats[t.dataset.srange]=t.value; renderMain(); return; }
  if (t.id==='importFile' && t.files[0]){ importFile(t.files[0]); t.value=''; }
});
document.addEventListener('keydown', e=>{
  if (e.target.id==='scan' && e.key==='Enter'){
    e.preventDefault(); const code=e.target.value.trim().toUpperCase(); e.target.value='';
    if(!code) return; const f=posFair(); if(!f) return;
    if (code==='CAIXA'||code==='BOX') { posAddBox(); return; }
    const r=S.recipes.find(x=>(x.code||'').toUpperCase()===code) || S.recipes.find(x=>x.name.toUpperCase()===code);
    if(r) posAddRecipe(r.id); else toast('Código '+code+' não encontrado.',true);
  }
});
modal.addEventListener('cancel', ()=>{ modalSave=null; });
window.addEventListener('hashchange', route);

/* ===================== Login & arranque ===================== */
document.addEventListener('focusout', ()=>setTimeout(flushRender,0));
const AUTH_ERR = { 'auth/invalid-credential':'Email ou palavra-passe errados.', 'auth/wrong-password':'Email ou palavra-passe errados.', 'auth/user-not-found':'Email ou palavra-passe errados.', 'auth/invalid-email':'Esse email não é válido.', 'auth/too-many-requests':'Demasiadas tentativas. Espera uns minutos e tenta de novo.', 'auth/network-request-failed':'Sem ligação à internet.' };
const lgErr = document.getElementById('lg_err');
document.getElementById('loginForm').addEventListener('submit', async e=>{
  e.preventDefault(); lgErr.textContent='';
  const btn=e.target.querySelector('button[type=submit]'); btn.disabled=true;
  try { await signInWithEmailAndPassword(auth, document.getElementById('lg_email').value.trim(), document.getElementById('lg_pass').value); }
  catch(err){ lgErr.textContent = AUTH_ERR[err.code] || 'Não foi possível entrar ('+err.code+').'; }
  btn.disabled=false;
});
document.getElementById('lg_reset').addEventListener('click', async ()=>{
  const em=document.getElementById('lg_email').value.trim();
  if (!em){ lgErr.textContent='Escreve primeiro o teu email.'; return; }
  try { await sendPasswordResetEmail(auth, em); lgErr.textContent='Enviámos um email para redefinir a palavra-passe.'; }
  catch(err){ lgErr.textContent = AUTH_ERR[err.code] || 'Não foi possível enviar o email ('+err.code+').'; }
});
function booted(){
  applyTheme();
  document.body.classList.remove('loading');
  if (location.hash==='#caixa' && !posFair()) location.hash='feiras';
  route();
}
onAuthStateChanged(auth, user=>{
  if (user){
    document.body.classList.add('in','loading');
    document.getElementById('main').innerHTML='<div class="empty" style="margin-top:40px"><b>A carregar…</b>A ir buscar os teus dados.</div>';
    startSync();
  } else {
    stopSync(); document.body.classList.remove('in','loading','pos');
    document.getElementById('lg_pass').value='';
  }
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(()=>{});
