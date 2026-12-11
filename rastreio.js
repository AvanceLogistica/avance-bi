/* ============================================================================
   AVANCE · RASTREIO DE CAMINHÕES (TV) — Combitrans ⇄ Moto Honda
   Lê do Supabase a cada 15 s:
   - rastreio_ultima  → posição atual de cada caminhão (enviada pelo celular do motorista, motorista.html)
   - rastreio_eventos → início/fim de turno, abertura de operação (QR do local), chegada/saída (área do local, pelo GPS)
   - rastreio_trilha  → rastro dos últimos minutos no mapa
   Viagem = saída de um local até a chegada no outro (Combitrans → Honda = peças; Honda → Combitrans = motos).
   Tempo parado = chegada até saída no mesmo local. Turnos: 1º 07h–16h, 2º 16h–01h.
   ============================================================================ */
const ATUALIZA_MS = 15000;
const SEM_SINAL_MIN = 5;          // sem posição nova há mais de 5 min = sem sinal
const TRILHA_MIN = 20;            // rastro dos últimos 20 min
const TRAJETO_MAX_MIN = 240;      // trajeto maior que 4 h não entra na média (pausa, pernoite...)
const POR_PAGINA = 10;
const CENTRO_PADRAO = [-3.08, -59.97];   // Manaus, até os locais serem marcados
const COR = { pecas:"#F2711C", motos:"#22D3EE", combitrans:"#22C55E", honda:"#E3172F", cinza:"#62708A", azul:"#3B82F6" };
const NOME = { combitrans:"Combitrans", honda:"Moto Honda" };

const sb = (typeof supabase !== "undefined" && typeof SUPABASE_URL !== "undefined" && SUPABASE_URL) ? supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c=>({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const p2 = (n) => String(n).padStart(2, "0");
const hhmm = (t) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const iso = (d) => `${d.getFullYear()}-${p2(d.getMonth()+1)}-${p2(d.getDate())}`;
const outro = (p) => p==="honda" ? "combitrans" : "honda";
function durTxt(min){ if(min == null || !isFinite(min)) return "—"; min = Math.round(min); return min < 60 ? `${min} min` : `${Math.floor(min/60)}h${p2(min%60)}`; }
function durKpi(min){ if(min == null || !isFinite(min)) return "—"; min = Math.round(min); return min < 60 ? `${min}<small>min</small>` : `${Math.floor(min/60)}h<small>${p2(min%60)}</small>`; }
function distM(a, b){ const R = 6371000, r = Math.PI/180; const dLa = (b.lat-a.lat)*r, dLo = (b.lng-a.lng)*r;
  const h = Math.sin(dLa/2)**2 + Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dLo/2)**2; return 2*R*Math.asin(Math.sqrt(h)); }

/* ---------------- turnos: 1º 07h–16h · 2º 16h–01h (até 04h ainda conta como 2º turno do dia anterior) ---------------- */
function turnoDe(t){
  const d = new Date(t), h = d.getHours();
  if(h >= 7 && h < 16){ const ini = new Date(d); ini.setHours(7,0,0,0); return { k:`${iso(d)}|1`, n:1, dia:iso(d), ini:+ini, fim:+ini + 9*3600e3 }; }
  if(h >= 16 || h < 4){ const b = new Date(d); if(h < 4) b.setDate(b.getDate()-1); b.setHours(16,0,0,0); return { k:`${iso(b)}|2`, n:2, dia:iso(b), ini:+b, fim:+b + 9*3600e3 }; }
  const ini = new Date(d); ini.setHours(7,0,0,0); return { k:`${iso(d)}|1`, n:1, dia:iso(d), ini:+ini, fim:+ini + 9*3600e3, antes:true };
}

/* ---------------- relógio ---------------- */
function relogio(){ const d = new Date(); $("hora").textContent = `${p2(d.getHours())}:${p2(d.getMinutes())}`; }
setInterval(relogio, 1000); relogio();

/* ---------------- mapa ---------------- */
let mapa = null, camadas = { pontos:null, trilhas:null, cams:null }, enquadrou = 0;
function iniciarMapa(){
  if(mapa || typeof L === "undefined") return;
  mapa = L.map("mapa", { zoomControl:false, attributionControl:true }).setView(CENTRO_PADRAO, 12);
  // mapa escuro da Esri (gratuito, sem chave): base + nomes de ruas/bairros por cima
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/";
  L.tileLayer(ESRI + "World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", { maxZoom:16, maxNativeZoom:16, attribution:"Mapa &copy; Esri, OpenStreetMap" }).addTo(mapa);
  L.tileLayer(ESRI + "World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", { maxZoom:16, maxNativeZoom:16, opacity:.9 }).addTo(mapa);
  camadas.pontos = L.layerGroup().addTo(mapa); camadas.trilhas = L.layerGroup().addTo(mapa); camadas.cams = L.layerGroup().addTo(mapa);
  mapa.on("click", aoClicarMapa);
}

/* ---------------- dados ---------------- */
let DADOS = null, VEICULOS = null, VEIC_EM = 0;
async function buscar(){
  const agora = Date.now();
  const desde = new Date(agora - 30*3600e3).toISOString();   // cobre o turno anterior inteiro
  if(!VEICULOS || agora - VEIC_EM > 10*60e3){
    const { data, error } = await sb.from("frota_veiculos").select("id,ordem,placa,motorista").order("ordem");
    if(error) throw error; VEICULOS = data || []; VEIC_EM = agora;
  }
  const [pt, ul, ev, tr] = await Promise.all([
    sb.from("rastreio_pontos").select("*"),
    sb.from("rastreio_ultima").select("*"),
    sb.from("rastreio_eventos").select("veiculo_id,motorista,tipo,ponto,em").gte("em", desde).order("em").limit(10000),
    sb.from("rastreio_trilha").select("veiculo_id,lat,lng,em").gte("em", new Date(agora - TRILHA_MIN*60e3).toISOString()).order("em").limit(5000),
  ]);
  const erro = [pt, ul, ev, tr].find(r=>r.error);
  if(erro) throw erro.error;
  return { pontos:pt.data || [], ultima:ul.data || [], eventos:ev.data || [], trilha:tr.data || [], veiculos:VEICULOS };
}

/* visitas a cada local, montadas a partir dos eventos de um caminhão (em ordem de horário) */
function visitas(evs){
  const V = []; let cur = null, quebra = true;
  const fecha = () => { if(cur && cur.fim == null){ cur.fim = cur.ult; cur.fimAprox = true; } };
  for(const e of evs){
    const t = +new Date(e.em);
    if(e.tipo === "turno_inicio" || e.tipo === "turno_fim"){ fecha(); cur = null; quebra = true; continue; }
    if(!e.ponto) continue;
    if(e.tipo === "chegada"){
      if(cur && cur.ponto === e.ponto && (cur.fim == null || t - cur.fim < 10*60e3)){ cur.fim = null; cur.fimAprox = false; cur.ult = Math.max(cur.ult, t); continue; }   // saiu e voltou na hora (sinal oscilando)
      fecha(); cur = { ponto:e.ponto, ini:t, op:null, fim:null, ult:t, quebra }; V.push(cur); quebra = false;
    } else if(e.tipo === "operacao"){
      if(cur && cur.ponto === e.ponto && (cur.fim == null || t - cur.fim < 15*60e3)){ if(cur.op == null) cur.op = t; cur.fim = null; cur.fimAprox = false; cur.ult = Math.max(cur.ult, t); continue; }
      fecha(); cur = { ponto:e.ponto, ini:t, op:t, fim:null, ult:t, iniAprox:true, quebra }; V.push(cur); quebra = false;
    } else if(e.tipo === "saida"){
      if(cur && cur.ponto === e.ponto && cur.fim == null){ cur.fim = t; cur.ult = t; }
    }
  }
  return V;
}
function viagensDe(V, veiculo_id){
  const out = [];
  for(let i = 1; i < V.length; i++){
    const a = V[i-1], b = V[i];
    if(b.quebra || a.ponto === b.ponto || a.fim == null) continue;
    const min = (b.ini - a.fim) / 60000;
    if(min < 0) continue;
    out.push({ veiculo_id, de:a.ponto, para:b.ponto, saida:a.fim, chegada:b.ini, min, aprox:!!(a.fimAprox || b.iniAprox), turno:turnoDe(b.ini).k });
  }
  return out;
}

function calcular(D){
  const agora = Date.now(), T = turnoDe(agora);
  const pontos = {}; D.pontos.forEach(p=>pontos[p.codigo] = p);
  const porV = {}; D.eventos.forEach(e=>(porV[e.veiculo_id] = porV[e.veiculo_id] || []).push(e));
  const ult = {}; D.ultima.forEach(u=>ult[u.veiculo_id] = u);
  const cams = [], viagens = [], paradas = [];
  D.veiculos.forEach(v=>{
    const evs = porV[v.id] || [], u = ult[v.id];
    const V = visitas(evs); viagens.push(...viagensDe(V, v.id));
    V.forEach(x=>{ if(x.fim != null && turnoDe(x.ini).k === T.k) paradas.push({ ponto:x.ponto, min:(x.fim - x.ini)/60000, aprox:!!(x.fimAprox || x.iniAprox) }); });
    const ultTurno = [...evs].reverse().find(e=>e.tipo==="turno_inicio" || e.tipo==="turno_fim");
    const posIdade = u ? (agora - +new Date(u.em)) / 60000 : null;
    const ativo = (ultTurno && ultTurno.tipo === "turno_inicio") || (posIdade != null && posIdade < 30 && evs.length);
    if(!ativo) return;
    const vl = V[V.length-1];
    let st;
    if(vl && vl.fim == null && !(ultTurno && +new Date(ultTurno.em) > vl.ult)){
      st = { k:vl.ponto, cor:COR[vl.ponto], t:`Na ${NOME[vl.ponto] || vl.ponto}`, sub:vl.op ? `operação aberta ${hhmm(vl.op)}` : `chegou ${hhmm(vl.ini)}`, desde:vl.ini };
    } else if(vl && vl.fim != null && !(ultTurno && +new Date(ultTurno.em) > vl.fim)){
      const para = outro(vl.ponto);
      st = { k:"trajeto", cor:para==="honda" ? COR.pecas : COR.motos, t:`→ ${NOME[para]}`, sub:para==="honda" ? "levando peças" : "levando motos", desde:vl.fim };
    } else {
      // turno iniciado e ainda sem leitura: se estiver dentro da área de um local, mostra lá
      const dentro = u && Object.values(pontos).find(p=>p.lat != null && distM(u, p) <= (p.raio_m || 250));
      st = dentro ? { k:dentro.codigo, cor:COR[dentro.codigo], t:`Na ${dentro.nome}`, sub:"aguardando leitura do QR", desde:ultTurno ? +new Date(ultTurno.em) : agora }
                  : { k:"aguardando", cor:COR.cinza, t:"Turno iniciado", sub:"aguardando 1ª leitura", desde:ultTurno ? +new Date(ultTurno.em) : agora };
    }
    const semSinal = posIdade == null || posIdade > SEM_SINAL_MIN;
    const motorista = u?.motorista || [...evs].reverse().find(e=>e.motorista)?.motorista || v.motorista || "";
    cams.push({ v, u, st, semSinal, posIdade, motorista, min:Math.max(0, (agora - st.desde)/60000), vgTurno:0 });
  });
  const doTurno = viagens.filter(x=>x.turno === T.k);
  cams.forEach(c=>c.vgTurno = doTurno.filter(x=>x.veiculo_id === c.v.id).length);
  const media = (ls) => { const b = ls.filter(x=>!x.aprox); const usa = b.length ? b : ls; return usa.length ? { m:usa.reduce((s,x)=>s+x.min, 0)/usa.length, aprox:!b.length } : null; };
  const trajC = media(doTurno.filter(x=>x.de==="combitrans" && x.min <= TRAJETO_MAX_MIN));
  const trajH = media(doTurno.filter(x=>x.de==="honda" && x.min <= TRAJETO_MAX_MIN));
  const parC = media(paradas.filter(x=>x.ponto==="combitrans" && x.min <= 600));
  const parH = media(paradas.filter(x=>x.ponto==="honda" && x.min <= 600));
  const hoje1 = viagens.filter(x=>x.turno === `${T.dia}|1`).length, hoje2 = viagens.filter(x=>x.turno === `${T.dia}|2`).length;
  cams.sort((a,b)=>(a.v.ordem||0) - (b.v.ordem||0));
  return { agora, T, pontos, cams, doTurno, trajC, trajH, parC, parH, hoje1, hoje2 };
}

/* ---------------- tela ---------------- */
let PAGINA = 0;
function renderizar(D){
  iniciarMapa();
  const C = calcular(D);
  // turno
  $("turno-nome").textContent = C.T.antes ? "Antes do 1º turno" : `${C.T.n}º TURNO`;
  $("turno-hora").textContent = C.T.n === 1 ? "07h às 16h" : "16h às 01h";
  // KPIs
  const pc = C.doTurno.filter(x=>x.de==="combitrans").length, mt = C.doTurno.filter(x=>x.de==="honda").length;
  $("k-vg").textContent = C.doTurno.length; $("k-pc").textContent = pc; $("k-mt").textContent = mt;
  $("k-vg-s").textContent = C.cams.length ? `${C.cams.length} caminhão(ões) em turno` : "concluídas";
  const kpi = (id, r) => { $(id).innerHTML = r ? (r.aprox ? "≈" : "") + durKpi(r.m) : "—"; };
  kpi("k-tc", C.trajC); kpi("k-th", C.trajH); kpi("k-pcb", C.parC); kpi("k-phd", C.parH);
  $("k-hoje").textContent = `hoje: 1º turno ${C.hoje1} · 2º turno ${C.hoje2} viagens`;
  const conta = (f) => C.cams.filter(f).length;
  $("a-tr").textContent = conta(c=>!c.semSinal && c.st.k==="trajeto");
  $("a-cb").textContent = conta(c=>!c.semSinal && c.st.k==="combitrans");
  $("a-hd").textContent = conta(c=>!c.semSinal && c.st.k==="honda");
  $("a-ss").textContent = conta(c=>c.semSinal);
  // lista (paginada: troca de página a cada atualização quando passa de 10)
  $("l-tot").textContent = C.cams.length ? `${C.cams.length} em turno` : "";
  const pags = Math.max(1, Math.ceil(C.cams.length / POR_PAGINA)); if(PAGINA >= pags) PAGINA = 0;
  const pag = C.cams.slice(PAGINA*POR_PAGINA, (PAGINA+1)*POR_PAGINA);
  $("lista").innerHTML = !C.cams.length ? `<div class="vazio">Nenhum caminhão em turno agora.<br>O caminhão aparece aqui quando o motorista toca em <b>Iniciar turno</b> no celular.</div>`
    : pag.map(c=>{
      const cor = c.semSinal ? COR.cinza : c.st.cor;
      const alto = (c.st.k==="trajeto" && c.min > 90) || ((c.st.k==="honda" || c.st.k==="combitrans") && c.min > 120);
      return `<div class="ln" style="--c:${cor};"><span class="n">${p2(c.v.ordem ?? "")}</span>
        <span class="id"><b>${esc(c.v.placa)}</b><span>${esc(c.motorista || "—")}</span></span>
        <span class="st" style="--c2:${c.st.cor};">${esc(c.st.t)}<small>${c.semSinal ? `⚠ sem sinal ${c.posIdade==null ? "" : "há " + durTxt(c.posIdade)}` : esc(c.st.sub)}</small></span>
        <span class="tm ${alto ? "alto" : ""}">${durTxt(c.min)}</span><span class="vg">${c.vgTurno}</span></div>`;
    }).join("");
  $("pag").textContent = pags > 1 ? `página ${PAGINA+1} de ${pags}` : "";
  PAGINA++;
  // mapa: locais
  camadas.pontos.clearLayers();
  const semLocal = [];
  Object.values(C.pontos).forEach(p=>{
    if(p.lat == null){ semLocal.push(p.nome); return; }
    const cor = COR[p.codigo] || COR.azul, n = C.cams.filter(c=>c.st.k===p.codigo).length;
    L.circle([p.lat, p.lng], { radius:p.raio_m || 250, color:cor, weight:2, opacity:.9, fillColor:cor, fillOpacity:.12, dashArray:"6 6" }).addTo(camadas.pontos);
    L.marker([p.lat + (p.raio_m || 250)/111000 + .0009, p.lng], { interactive:false, zIndexOffset:2000, icon:L.divIcon({ className:"", iconSize:null, html:`<div class="pt-lb" style="--c:${cor};">${esc(p.nome.toUpperCase())}<small>${n} caminhão(ões) no local</small></div>` }) }).addTo(camadas.pontos);
  });
  $("sem-local").style.display = semLocal.length ? "" : "none";
  $("sem-local").textContent = semLocal.length ? `⚠ Local ainda não marcado no mapa: ${semLocal.join(" e ")} — use “⚙ Locais e QR Codes” ou leia o QR do local uma vez` : "";
  // rastros
  camadas.trilhas.clearLayers();
  const ativos = new Set(C.cams.map(c=>c.v.id)), corDe = {}; C.cams.forEach(c=>corDe[c.v.id] = c.semSinal ? COR.cinza : c.st.cor);
  const tr = {}; D.trilha.forEach(t=>{ if(ativos.has(t.veiculo_id)) (tr[t.veiculo_id] = tr[t.veiculo_id] || []).push([t.lat, t.lng]); });
  Object.entries(tr).forEach(([id, pts])=>{ if(pts.length > 1) L.polyline(pts, { color:corDe[id], weight:3, opacity:.45 }).addTo(camadas.trilhas); });
  // caminhões
  camadas.cams.clearLayers();
  const limites = [];
  // caminhões dentro de um local ficam em roda em volta do centro (senão ficam um em cima do outro)
  const noLocal = {}; C.cams.forEach(c=>{ const p = C.pontos[c.st.k]; if(p && p.lat != null && !c.semSinal) (noLocal[p.codigo] = noLocal[p.codigo] || []).push(c); });
  const posMapa = new Map();
  Object.entries(noLocal).forEach(([k, ls])=>{
    const p = C.pontos[k], r = ls.length > 1 ? Math.max(70, (p.raio_m || 250) * .55) : 0;
    ls.forEach((c,i)=>{ const a = 2*Math.PI*i/ls.length - Math.PI/2;
      posMapa.set(c, [p.lat - r*Math.sin(a)/111000, p.lng + r*Math.cos(a)/(111000*Math.cos(p.lat*Math.PI/180))]); });
  });
  C.cams.forEach(c=>{
    if(!c.u) return;
    const cor = c.semSinal ? COR.cinza : c.st.cor;
    L.marker(posMapa.get(c) || [c.u.lat, c.u.lng], { zIndexOffset:c.semSinal ? 0 : 1000, icon:L.divIcon({ className:"", iconSize:null,
      html:`<div class="mk ${c.semSinal ? "velho" : ""}" style="--c:${cor};"><b>${p2(c.v.ordem ?? "")}</b><span>${esc(c.v.placa)}</span></div>` }) }).addTo(camadas.cams);
    limites.push([c.u.lat, c.u.lng]);
  });
  // enquadra locais + caminhões (na 1ª vez e depois a cada 5 min — a TV fica sozinha)
  Object.values(C.pontos).forEach(p=>{ if(p.lat != null) limites.push([p.lat, p.lng]); });
  if(limites.length && Date.now() - enquadrou > 5*60e3 && !MARCANDO){
    if(limites.length === 1) mapa.setView(limites[0], 15); else mapa.fitBounds(limites, { paddingTopLeft:[60, 120], paddingBottomRight:[60, 90], maxZoom:16 });
    enquadrou = Date.now();
  }
  ULTIMO = { D, C };
}

/* ---------------- atualização ---------------- */
let ULTIMO = null, ATUALIZANDO = false;
async function atualizar(){
  if(ATUALIZANDO || !sb) return; ATUALIZANDO = true;
  const vivo = $("vivo");
  try{
    const D = await buscar();
    renderizar(D);
    vivo.classList.remove("erro"); vivo.querySelector("span").textContent = `Ao vivo · ${hhmm(Date.now())}`;
    const msg = !D.veiculos.length ? "⚠ Sem permissão para ver os caminhões — este usuário precisa do perfil TV ou de um perfil da operação" : "";
    $("aviso").textContent = msg; $("aviso").classList.toggle("on", !!msg);
  }catch(e){
    console.warn(e);
    vivo.classList.add("erro"); vivo.querySelector("span").textContent = "Sem conexão";
    const faltaSql = /rastreio_|does not exist|schema cache/i.test(e?.message || "");
    $("aviso").textContent = faltaSql ? "⚠ Falta rodar o SQL do rastreio no Supabase" : "⚠ Não foi possível atualizar — tentando de novo";
    $("aviso").classList.add("on");
  }finally{ ATUALIZANDO = false; }
}

/* ---------------- login ---------------- */
window.entrar = async (ev) => {
  ev.preventDefault();
  const btn = $("lg-btn"), err = $("lg-err"); err.textContent = ""; btn.disabled = true; btn.textContent = "Entrando...";
  const { error } = await sb.auth.signInWithPassword({ email:$("lg-email").value.trim(), password:$("lg-senha").value });
  btn.disabled = false; btn.textContent = "Entrar";
  if(error){ err.textContent = /invalid login/i.test(error.message) ? "E-mail ou senha incorretos." : error.message; return; }
  $("login").classList.remove("on"); atualizar();
};

/* ---------------- configuração: locais e QR Codes ---------------- */
let CFG_PONTOS = [], CFG_CAMS = [], MARCANDO = null;
window.abrirConfig = async () => {
  $("cfg").classList.add("on");
  const { data:pt, error } = await sb.from("rastreio_pontos").select("*").order("codigo");
  if(error){ $("cfg-pontos").innerHTML = `<tr><td colspan="5" style="color:#FF8C99;">${esc(error.message)} — rode o SQL do rastreio no Supabase.</td></tr>`; return; }
  CFG_PONTOS = pt || []; pintarPontos();
  // garante um código (QR) para cada caminhão do cadastro e lista para imprimir
  const { data:vs } = await sb.from("frota_veiculos").select("id,ordem,placa,motorista").order("ordem");
  let { data:tk, error:e2 } = await sb.from("rastreio_veiculos").select("veiculo_id,token,ativo");
  if(e2){ $("cfg-cams").innerHTML = `<span style="color:#FF8C99;">Sem permissão para gerar os QR Codes dos caminhões (${esc(e2.message)}).</span>`; return; }
  const tem = new Set((tk || []).map(t=>t.veiculo_id));
  const faltam = (vs || []).filter(v=>!tem.has(v.id)).map(v=>({ veiculo_id:v.id }));
  if(faltam.length){ await sb.from("rastreio_veiculos").insert(faltam); ({ data:tk } = await sb.from("rastreio_veiculos").select("veiculo_id,token,ativo")); }
  const tok = {}; (tk || []).forEach(t=>{ if(t.ativo) tok[t.veiculo_id] = t.token; });
  CFG_CAMS = (vs || []).filter(v=>tok[v.id]).map(v=>({ ...v, token:tok[v.id] }));
  $("cfg-cams").innerHTML = CFG_CAMS.map((v,i)=>`<label><input type="checkbox" data-i="${i}" checked> <b>${p2(v.ordem ?? "")}</b> ${esc(v.placa)}</label>`).join("") || `<span style="color:var(--soft)">Nenhum caminhão no cadastro de Frota.</span>`;
};
window.fecharConfig = () => $("cfg").classList.remove("on");
function pintarPontos(){
  $("cfg-pontos").innerHTML = CFG_PONTOS.map((p,i)=>`<tr><td><b>${esc(p.nome)}</b></td>
    <td><input type="number" step="any" id="cp-lat-${i}" value="${p.lat ?? ""}" placeholder="-3.0..."></td>
    <td><input type="number" step="any" id="cp-lng-${i}" value="${p.lng ?? ""}" placeholder="-59.9..."></td>
    <td style="width:110px;"><input type="number" min="50" max="3000" step="10" id="cp-raio-${i}" value="${p.raio_m || 250}"></td>
    <td><button class="b" onclick="marcarNoMapa(${i})">📍 Marcar no mapa</button></td></tr>`).join("");
}
window.marcarNoMapa = (i) => { MARCANDO = i; $("cfg").classList.remove("on"); $("marcando-nome").textContent = CFG_PONTOS[i].nome; $("marcando").classList.add("on"); document.body.classList.remove("ocioso"); };
window.cancelarMarcar = () => { MARCANDO = null; $("marcando").classList.remove("on"); $("cfg").classList.add("on"); };
function aoClicarMapa(e){
  if(MARCANDO == null) return;
  const i = MARCANDO; MARCANDO = null; $("marcando").classList.remove("on"); $("cfg").classList.add("on");
  $(`cp-lat-${i}`).value = e.latlng.lat.toFixed(6); $(`cp-lng-${i}`).value = e.latlng.lng.toFixed(6);
  $("cfg-pontos-msg").textContent = `Posição da ${CFG_PONTOS[i].nome} marcada — clique em Salvar locais.`;
}
window.salvarPontos = async () => {
  const linhas = CFG_PONTOS.map((p,i)=>{
    const lat = parseFloat($(`cp-lat-${i}`).value), lng = parseFloat($(`cp-lng-${i}`).value), raio = parseInt($(`cp-raio-${i}`).value, 10) || 250;
    return { codigo:p.codigo, nome:p.nome, lat:isFinite(lat) ? lat : null, lng:isFinite(lng) ? lng : null, raio_m:Math.min(3000, Math.max(50, raio)), atualizado_em:new Date().toISOString() };
  });
  const { error } = await sb.from("rastreio_pontos").upsert(linhas);
  $("cfg-pontos-msg").textContent = error ? "⚠ Não salvou: " + error.message : "✓ Locais salvos. Os celulares pegam a posição nova ao abrir a página ou ler um QR.";
  if(!error){ enquadrou = 0; atualizar(); }
};
window.marcarCams = (v) => document.querySelectorAll("#cfg-cams input").forEach(c=>c.checked = v);
function qrSvg(texto){ const q = qrcode(0, "M"); q.addData(texto); q.make(); return q.createSvgTag({ cellSize:8, margin:2, scalable:true }); }
window.imprimirQR = (locais, caminhoes) => {
  const base = new URL("motorista.html", location.href).href;
  let html = "";
  if(locais) html += `<div class="pq-locais">${CFG_PONTOS.map(p=>`<div class="pq"><h5>${esc(p.nome.toUpperCase())}</h5>
    <p style="font-size:16pt;">Motorista: na abertura da operação, abra a página do rastreio no celular e toque em <b>Ler QR do local</b>.</p>
    ${qrSvg(`${base}?p=${p.codigo}`)}<p>Avance Logística · Rastreio de caminhões</p></div>`).join("")}</div>`;
  if(caminhoes){
    const marc = [...document.querySelectorAll("#cfg-cams input:checked")].map(c=>CFG_CAMS[+c.dataset.i]).filter(Boolean);
    if(!marc.length && !locais){ alert("Marque pelo menos um caminhão."); return; }
    html += `<div class="pq-cams">${marc.map(v=>`<div class="pq"><h5>${p2(v.ordem ?? "")} · ${esc(v.placa)}</h5>${qrSvg(`${base}?t=${v.token}`)}<p>Leia com a câmera do celular para começar o turno</p></div>`).join("")}</div>`;
  }
  $("impressao").innerHTML = html;
  setTimeout(()=>window.print(), 150);
};

/* ---------------- início ---------------- */
async function iniciar(){
  if(!sb){ $("vivo").querySelector("span").textContent = "Sem banco configurado"; return; }
  iniciarMapa();
  const { data:{ session } } = await sb.auth.getSession();
  if(!session){ $("login").classList.add("on"); return; }
  atualizar();
}
setInterval(()=>{ if(!$("login").classList.contains("on")) atualizar(); }, ATUALIZA_MS);
setTimeout(()=>location.reload(), 4*3600e3);   // recarrega a cada 4 h para pegar versões novas
window.rastreioRenderizarTeste = renderizar;    // usado só nos testes locais
async function manterAcesa(){ try{ if("wakeLock" in navigator) await navigator.wakeLock.request("screen"); }catch(e){} }
document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="visible") manterAcesa(); }); manterAcesa();
let ocioso; document.addEventListener("mousemove", ()=>{ document.body.classList.remove("ocioso"); clearTimeout(ocioso); ocioso = setTimeout(()=>document.body.classList.add("ocioso"), 4000); });
iniciar();
