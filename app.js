/* AnatoScan — fluxo do escaneamento: câmera, voz, etapas, histórico e resultado. */
(function () {
  'use strict';
  const APP_VERSION = '1.3.0';
  const M = window.Medidas;
  const $ = s => document.querySelector(s);
  const MODO_TESTE = new URLSearchParams(location.search).get('teste') === '1';
  const N_CAPTURAS = 12;          // quadros parados usados em cada captura
  const N_PESCOCO = 8;            // captura rápida do pescoço (cabeça para cima)
  const PESCOCO_MAX_MS = 15000;   // se não conseguir ver o pescoço em 15 s, segue sem ele
  const FOLGA_MIN_CM = 5;         // distância mínima braço–corpo, de frente (cotovelo, antebraço, punho)
  const FOLGA_AXILA_CM = 2;       // perto da axila o braço também não pode encostar
  const CONTAGEM_MS = MODO_TESTE ? 1500 : 10000; // tempo para ir até o lugar depois de tocar em "Pronto"
  const LS_CFG = 'anatoscan.cfg';
  const LS_ULTIMO = 'anatoscan.ultimo'; // formato antigo (até 1.0.5), migrado para o histórico
  const PROC_ALTURA = 640;        // altura (px) da imagem processada

  $('#versao').textContent = 'v' + APP_VERSION;

  // ---------- armazenamento simples (configurações) ----------
  function lerJSON(chave) { try { const s = localStorage.getItem(chave); return s ? JSON.parse(s) : null; } catch (e) { return null; } }
  function gravarJSON(chave, obj) {
    try {
      const s = JSON.stringify(obj);
      localStorage.setItem(chave, s);
      return localStorage.getItem(chave) === s;
    } catch (e) { return false; }
  }
  const cfg = Object.assign({ alturaCm: null, camera: 'user', calibracao: {}, camCfg: {} }, lerJSON(LS_CFG) || {});

  function toast(msg, erro) {
    const t = $('#toast'); t.textContent = msg; t.className = 'vis' + (erro ? ' erro' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = ''; }, erro ? 6000 : 2500);
  }
  // Telas + botão "voltar" do Android: cada tela entra no histórico do navegador,
  // então voltar navega dentro do app em vez de fechá-lo.
  const LS_TELA = 'anatoscan.tela';
  function mostrarTela(id, modo) {
    document.querySelectorAll('.tela').forEach(t => t.classList.toggle('ativa', t.id === id));
    window.scrollTo(0, 0);
    const st = { tela: id };
    try {
      if (modo === 'trocar') history.replaceState(st, '');
      else if (modo !== 'voltando' && !(history.state && history.state.tela === id && !history.state.visor)) history.pushState(st, '');
    } catch (e) { }
    lembrarTela(id);
    const banner = $('#atualizacao');
    if (banner) banner.style.display = (versaoNova && id !== 'telaScanner') ? 'flex' : 'none';
  }
  function lembrarTela(id) {
    try {
      const v = { tela: id === 'telaScanner' ? 'telaInicio' : id, id: (id === 'telaResultado' && atual) ? atual.id : null, t: Date.now() };
      localStorage.setItem(LS_TELA, JSON.stringify(v));
    } catch (e) { }
  }

  // ---------- histórico (IndexedDB: banco do navegador, só neste aparelho) ----------
  const Hist = {
    db: null,
    abrir() {
      if (this.db) return Promise.resolve(this.db);
      return new Promise((ok, falha) => {
        const r = indexedDB.open('anatoscan', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('escaneamentos', { keyPath: 'id' }); };
        r.onsuccess = () => { this.db = r.result; ok(this.db); };
        r.onerror = () => falha(r.error);
      });
    },
    async tx(modo, fn) {
      const db = await this.abrir();
      return new Promise((ok, falha) => {
        const t = db.transaction('escaneamentos', modo), st = t.objectStore('escaneamentos');
        let res; const req = fn(st); if (req) req.onsuccess = () => { res = req.result; };
        t.oncomplete = () => ok(res); t.onerror = () => falha(t.error); t.onabort = () => falha(t.error || new Error('abortado'));
      });
    },
    // Grava e confere lendo de volta (erro de gravação é tratado como grave).
    async salvar(rec) {
      await this.tx('readwrite', st => st.put(rec));
      const volta = await this.ler(rec.id);
      if (!volta || volta.data !== rec.data || volta.alturaCm !== rec.alturaCm) throw new Error('conferência falhou');
      return true;
    },
    ler(id) { return this.tx('readonly', st => st.get(id)); },
    listar() { return this.tx('readonly', st => st.getAll()).then(l => (l || []).sort((a, b) => (a.data < b.data ? 1 : -1))); },
    excluir(id) { return this.tx('readwrite', st => st.delete(id)); }
  };
  function pedirPersistencia() { try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => { }); } catch (e) { } }
  const novoId = () => 'scan-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  function dataURLparaBlob(u) {
    if (!u || typeof u !== 'string' || !u.startsWith('data:')) return null;
    const [cab, dados] = u.split(','); const tipo = (cab.match(/data:([^;]+)/) || [])[1] || 'image/png';
    const bin = atob(dados); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: tipo });
  }
  function blobParaDataURL(b) {
    return new Promise(ok => { if (!b) return ok(null); const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => ok(null); r.readAsDataURL(b); });
  }
  // Migra o "último resultado" do formato antigo para o histórico (só apaga o antigo depois de conferir).
  async function migrarAntigo() {
    const u = lerJSON(LS_ULTIMO);
    if (!u || !u.frente) return;
    try {
      const rec = { id: 'scan-migrado-' + (u.data || Date.now()), data: u.data || new Date().toISOString(), alturaCm: u.alturaCm, versao: u.versao || 'antiga',
        frente: u.frente, lado: u.lado, bracos: {}, imgFrente: dataURLparaBlob(u.imgFrente), imgLado: dataURLparaBlob(u.imgLado) };
      await Hist.salvar(rec);
      localStorage.removeItem(LS_ULTIMO);
    } catch (e) { /* mantém o antigo onde está */ }
  }

  // ---------- voz e bipes ----------
  const Voz = {
    ativa: true, voz: null,
    iniciar() {
      if (!('speechSynthesis' in window)) { this.ativa = false; return; }
      const escolher = () => {
        const vs = speechSynthesis.getVoices();
        this.voz = vs.find(v => /pt[-_]BR/i.test(v.lang)) || vs.find(v => /^pt/i.test(v.lang)) || null;
      };
      escolher(); speechSynthesis.onvoiceschanged = escolher;
    },
    falar(txt) {
      Voz.ultimoTexto = txt;
      if (!this.ativa || !('speechSynthesis' in window)) return;
      try {
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(txt);
        u.lang = 'pt-BR'; if (this.voz) u.voice = this.voz; u.rate = 1.02;
        speechSynthesis.speak(u);
      } catch (e) { /* sem voz: segue só com texto */ }
    }
  };
  let audioCtx = null;
  function bipe(freq, dur) {
    try {
      if (!audioCtx) return;
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0.18, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch (e) { }
  }

  // Instrução com "anti-tremedeira": só troca se a nova se mantiver por 0,9 s; repete a cada 12 s.
  const Instr = {
    chave: null, cand: null, candT: 0, falaT: 0,
    definir(chave, msg, t, imediato) {
      if (chave === this.chave) {
        if (t - this.falaT > 12000) { Voz.falar(msg); this.falaT = t; }
        return;
      }
      if (chave !== this.cand) { this.cand = chave; this.candT = t; }
      if (imediato || t - this.candT >= 900) {
        this.chave = chave; this.cand = chave;
        $('#instrucao').textContent = msg; Voz.falar(msg); this.falaT = t;
      }
    },
    zerar() { this.chave = null; this.cand = null; }
  };

  // ---------- nível do celular (sensor de inclinação) ----------
  // Celular em pé e reto: beta ≈ 90°. Inclinação = quanto se afasta disso (para frente/trás) e de lado (gamma).
  const Nivel = { frente: null, lado: null, ok: false };
  function aoInclinar(e) {
    if (e.beta == null) return;
    Nivel.frente = e.beta - 90; Nivel.lado = e.gamma || 0; Nivel.ok = true;
    if (S && S.estado === 'preparar') mostrarNivel();
    if (S && CAPTURA[S.estado]) S.inclinacoes.push(Math.max(Math.abs(Nivel.frente), Math.abs(Nivel.lado)));
  }
  window.addEventListener('deviceorientation', aoInclinar);
  function inclinacaoAtual() { return Nivel.ok ? Math.max(Math.abs(Nivel.frente), Math.abs(Nivel.lado)) : null; }
  function mostrarNivel() {
    const el = $('#nivelTxt'), i = inclinacaoAtual();
    if (i == null) { el.textContent = 'Nível: sensor indisponível neste aparelho'; el.className = ''; $('#btnProntoPrep').textContent = 'Pronto, começar'; return; }
    el.textContent = 'Inclinação: ' + Math.round(Math.abs(Nivel.frente)) + '° · de lado: ' + Math.round(Math.abs(Nivel.lado)) + '°' + (i <= 5 ? ' — reto ✓' : i <= 10 ? ' — endireite um pouco' : ' — muito inclinado');
    el.className = i <= 5 ? 'bom' : i <= 10 ? 'medio' : 'ruim';
    $('#btnProntoPrep').textContent = i > 10 ? 'Começar mesmo assim (celular inclinado)' : 'Pronto, começar';
  }

  // ---------- etapas ----------
  // frente → girar1 → bracos2 → lado1 (tronco) → umBraco1 → girar2 → umBraco2 → pronto
  const BARRA = { preparar: 0, contagem: 0, enquadrar: 0, posicao: 1, frente: 1, pescocoFrente: 1, girar1: 2, pescocoLado: 2, bracos2: 2, lado1: 2, umBraco1: 3, girar2: 4, umBraco2: 4, pronto: 5 };
  const NOMES = { preparar: 'Preparar o local', contagem: 'Vá para o seu lugar', enquadrar: 'Enquadrar', posicao: 'De frente', frente: 'De frente', pescocoFrente: 'Pescoço', pescocoLado: 'Pescoço', girar1: 'Girar', bracos2: 'De lado', lado1: 'De lado',
    umBraco1: 'Braço 1', girar2: 'Outro lado', umBraco2: 'Braço 2', pronto: 'Pronto' };
  const CAPTURA = { frente: 1, pescocoFrente: 1, lado1: 1, pescocoLado: 1, umBraco1: 1, umBraco2: 1 };
  const nomeLado = l => (l === 'dir' ? 'direito' : 'esquerdo');
  const nomeLadoF = l => (l === 'dir' ? 'direita' : 'esquerda'); // para palavras femininas (mão)
  const outro = l => (l === 'dir' ? 'esq' : 'dir');
  const sufixo = l => (l === 'dir' ? '_R' : '_L');
  let S = null;
  function novoEstado() {
    return { estado: 'preparar', contagemFim: null, inclinacoes: [], enqOk: false, falhas: 0, capt: [], paradoDesde: null, anterior: null,
      frente: null, lado: null, bracos: {}, pescoco: {}, razaoFrente: null, perto1: null, imgFrente: null, imgLado: null };
  }
  function irPara(estado) {
    S.estado = estado; S.capt = []; S.paradoDesde = null; S.falhas = 0; S.etapaDesde = null;
    const e = BARRA[estado];
    document.querySelectorAll('#etapas i').forEach((el, i) => { el.className = i < e ? 'feito' : i === e ? 'atual' : ''; });
    $('#nomeEtapa').textContent = NOMES[estado];
    $('#folgas').style.display = (estado === 'posicao' || estado === 'frente') ? '' : 'none';
    $('#preparo').style.display = estado === 'preparar' ? '' : 'none';
    $('#guias').style.display = (estado === 'preparar' || estado === 'contagem') ? 'block' : 'none';
    progresso(0);
  }
  function progresso(p) {
    $('#prog').classList.toggle('vis', p > 0);
    $('#prog b').style.width = Math.round(p * 100) + '%';
  }

  const PONTOS_MOV = [0, 11, 12, 23, 24, 25, 26, 27, 28];
  function movimento(lm) {
    if (!S.anterior) { S.anterior = lm.map(p => ({ x: p.x, y: p.y })); return 1; }
    const t = Math.abs(((lm[23].y + lm[24].y) - (lm[11].y + lm[12].y)) / 2) || 0.2;
    let soma = 0;
    for (const i of PONTOS_MOV) soma += Math.hypot(lm[i].x - S.anterior[i].x, lm[i].y - S.anterior[i].y);
    S.anterior = lm.map(p => ({ x: p.x, y: p.y }));
    return soma / PONTOS_MOV.length / t;
  }

  // Enquadramento pelos pontos do corpo, com folga depois de enquadrado.
  // lateral=false (de lado): não exige centro — a pessoa pode ficar de um lado para caber o braço.
  function enquadramento(m, P, lm, lateral) {
    const vis = i => (lm[i].visibility == null ? 1 : lm[i].visibility) >= 0.5;
    const par = (a, b) => vis(a) || vis(b);
    if (!vis(0) && !par(11, 12)) return { ok: false, chave: 'cabeca', msg: 'Não estou vendo sua cabeça e seus ombros. Afaste-se um pouco.' };
    if (!par(23, 24) || !par(11, 12)) return { ok: false, chave: 'corpo', msg: 'Fique com o corpo inteiro na frente da câmera.' };
    if (!par(27, 28) || (!par(29, 30) && !par(31, 32))) return { ok: false, chave: 'pes', msg: 'Afaste-se um pouco: preciso ver os seus pés.' };
    const sh = M.meio(P.SH_L, P.SH_R), hp = M.meio(P.HIP_L, P.HIP_R);
    const T = Math.abs(hp.y - sh.y);
    const pescoco = Math.max(sh.y - P.NOSE.y, T * 0.2);
    const topo = P.NOSE.y - 0.75 * pescoco;
    const pes = [P.HEEL_L, P.HEEL_R, P.FT_L, P.FT_R].filter(p => p.v >= 0.5).map(p => p.y);
    const base = (pes.length ? Math.max.apply(null, pes) : Math.max(P.AN_L.y, P.AN_R.y) + 0.03 * m.h) + 0.01 * m.h;
    const folga = !!(S && S.enqOk);
    if (topo < (folga ? -0.03 : 0.005) * m.h) return { ok: false, chave: 'topo', msg: 'Sua cabeça está cortada. Afaste-se um pouco.' };
    if (base > (folga ? 1.03 : 0.995) * m.h) return { ok: false, chave: 'base', msg: 'Seus pés estão cortados. Afaste-se um pouco.' };
    if (base - topo < (folga ? 0.40 : 0.48) * m.h) return { ok: false, chave: 'perto', msg: 'Aproxime-se um pouco da câmera.' };
    if (lateral) {
      const cx = (P.HIP_L.x + P.HIP_R.x) / 2 / m.w;
      // imagem "crua": o lado esquerdo da imagem é o lado direito da pessoa
      if (cx < (folga ? 0.2 : 0.3)) return { ok: false, chave: 'esq', msg: 'Dê um passo para a sua esquerda.' };
      if (cx > (folga ? 0.8 : 0.7)) return { ok: false, chave: 'dir', msg: 'Dê um passo para a sua direita.' };
    } else if (Math.min(sh.x, hp.x) < 0.04 * m.w || Math.max(sh.x, hp.x) > 0.96 * m.w) {
      return { ok: false, chave: 'borda', msg: 'Você está muito na beirada da imagem. Vá um pouco para o meio.' };
    }
    const lv = M.limitesVerticais(m, P, Math.max(T, 10));
    const alturaPx = lv ? lv.base - lv.topo + 1 : base - topo;
    return { ok: true, T, alturaPx };
  }

  // De frente: braços afastados do corpo (em cm, usando a altura como régua) e pés afastados.
  function poseFrente(m, P, lm, enq) {
    const razao = M.dist(P.SH_L, P.SH_R) / enq.T;
    if (razao < 0.45) return { ok: false, chave: 'deFrente', msg: 'Fique de frente para a câmera.' };
    const fb = M.folgaBracos(m, lm) || {};
    const cmPx = (cfg.alturaCm || 170) / enq.alturaPx;
    const cm = { dir: fb.dir == null ? null : fb.dir * cmPx, esq: fb.esq == null ? null : fb.esq * cmPx };
    mostrarFolgas(cm);
    const aE = M.anguloBraco(P.SH_L, P.WR_L), aD = M.anguloBraco(P.SH_R, P.WR_R);
    if (Math.max(aE, aD) > 55) return { ok: false, chave: 'baixarBracos', msg: 'Abaixe um pouco os braços, com as palmas viradas para as coxas.' };
    const axila = ['dir', 'esq'].filter(l => fb['axila_' + l] != null && fb['axila_' + l] * cmPx < FOLGA_AXILA_CM);
    const piores = ['dir', 'esq'].filter(l => cm[l] == null || cm[l] < FOLGA_MIN_CM);
    if (!piores.length && axila.length) {
      return { ok: false, chave: 'axila_' + axila.join(''), msg: axila.length === 2 ? 'Abra um pouco mais os braços: eles estão encostando perto das axilas.' : 'Abra um pouco mais o braço ' + nomeLado(axila[0]) + ': ele está encostando perto da axila.' };
    }
    if (piores.length) {
      const l = piores.length === 2 ? (cm.dir == null ? 'dir' : cm.esq == null ? 'esq' : (cm.dir <= cm.esq ? 'dir' : 'esq')) : piores[0];
      const quanto = cm[l] == null ? '' : ' Está a ' + Math.round(cm[l]) + ' centímetros.';
      const msg = piores.length === 2 ? 'Afaste os dois braços do corpo, como um A, com as palmas viradas para as coxas.' + quanto
        : 'Afaste o braço ' + nomeLado(l) + ' do corpo.' + quanto;
      return { ok: false, chave: 'folga_' + piores.join(''), msg };
    }
    for (const l of ['dir', 'esq']) {
      const mi = M.maoInteira(m, P, sufixo(l));
      if (!mi.ok) return { ok: false, chave: 'mao_' + l + '_' + mi.motivo, msg: msgMao(l, mi.motivo) };
    }
    const pes = M.dist(P.AN_L, P.AN_R) / Math.max(M.dist(P.HIP_L, P.HIP_R), 1);
    if (pes < 1.5) return { ok: false, chave: 'abrirPes', msg: 'Afaste mais os pés, um pouco além da largura dos ombros, sem as coxas se tocarem.' };
    if (pes > 2.8) return { ok: false, chave: 'fecharPes', msg: 'Aproxime um pouco os pés.' };
    return { ok: true, razao };
  }
  function msgMao(l, motivo) {
    if (motivo === 'borda') return 'Sua mão ' + nomeLadoF(l) + ' está saindo da imagem. Afaste-se um pouco ou vá mais para o meio.';
    if (motivo === 'invisivel') return 'Não estou vendo sua mão ' + nomeLadoF(l) + '. Deixe as mãos à mostra, longe do corpo.';
    return 'Sua mão ' + nomeLadoF(l) + ' parece cortada por algo na frente, como uma porta ou um móvel. Procure um lugar com mais espaço.';
  }
  // De lado: confere as mãos dos braços esticados (o braço escondido atrás do corpo não entra)
  function maosDeLado(m, P, T) {
    for (const sf of ['_L', '_R']) {
      if (!M.estaLevantado(P, sf, T) || P['WR' + sf].v < 0.75) continue;
      const mi = M.maoInteira(m, P, sf);
      if (!mi.ok) return mi.motivo === 'borda' ? ['mao', MSG_MAO] : ['maoCortada', 'Sua mão parece cortada por algo na frente, como uma porta ou um móvel. Procure um lugar com mais espaço.'];
    }
    return null;
  }
  function mostrarFolgas(cm) {
    for (const l of ['dir', 'esq']) {
      const el = $(l === 'dir' ? '#folgaDir' : '#folgaEsq');
      const v = cm[l];
      el.textContent = 'Braço ' + nomeLado(l) + ': ' + (v == null ? '?' : Math.round(v) + ' cm');
      el.className = v != null && v >= FOLGA_MIN_CM ? 'bom' : 'ruim';
    }
  }

  // De lado: perfil + braços.
  const deLado = (P, T) => M.dist(P.SH_L, P.SH_R) / T < (S.razaoFrente || 0.7) * 0.35;
  const caido = (P, suf, T) => P['WR' + suf].y > (P.SH_L.y + P.SH_R.y) / 2 + 0.5 * T;

  // braço esticado mas abaixo da altura do ombro (ficaria na frente do peito)
  const abaixoDoOmbro = (P, suf, T) => P['WR' + suf].y > P['SH' + suf].y + 0.12 * T;
  const MSG_ALTURA = 'Levante um pouco mais os braços, até a altura dos ombros.';
  const MSG_MAO = 'Sua mão está saindo da imagem. Dê um passo para trás, para longe da direção do braço.';

  /* Núcleo: recebe um quadro (pontos + máscara) e avança as etapas. t = tempo em ms. Exposto para os testes. */
  function processarQuadro(lm, mask, W, H, t) {
    if (!S || S.estado === 'pronto') return;
    Diag.registrar(lm, mask, W, H, t);
    if (S.estado === 'preparar') { desenharOverlay(lm, mask, W, H); return; } // em silêncio: a pessoa ajusta o local
    if (S.estado === 'contagem') {
      desenharOverlay(lm, mask, W, H);
      if (S.contagemFim == null) S.contagemFim = t + CONTAGEM_MS;
      const falta = Math.ceil((S.contagemFim - t) / 1000);
      if (falta > 0) {
        if (falta !== S.ultimoSeg) { S.ultimoSeg = falta; $('#instrucao').textContent = 'Começando em ' + falta + '…'; if (falta <= 3) bipe(520, 0.08); }
        return;
      }
      irPara('enquadrar'); bipe(760, 0.15);
      return Instr.definir('inicio', 'Vamos começar. Fique onde eu possa ver o seu corpo inteiro, da cabeça aos pés.', t, true);
    }
    if (!lm || !mask) {
      S.anterior = null; S.paradoDesde = null;
      if (CAPTURA[S.estado]) { S.capt = []; progresso(0); }
      Instr.definir('semPessoa', 'Não estou vendo você. Fique em frente à câmera, a uns 2 a 3 metros.', t);
      desenharOverlay(null, null, W, H);
      return;
    }
    const m = new M.Mascara(mask, W, H);
    const P = M.pontos(lm, W, H);
    desenharOverlay(lm, mask, W, H);
    const lateral = S.estado === 'enquadrar' || S.estado === 'posicao' || S.estado === 'frente';
    const enq = enquadramento(m, P, lm, lateral);
    S.enqOk = enq.ok;
    const mov = movimento(lm);
    const e = S.estado;

    if (e === 'enquadrar') {
      if (!enq.ok) return Instr.definir(enq.chave, enq.msg, t);
      bipe(660, 0.12); irPara('posicao');
      return Instr.definir('posA', 'Ótimo, estou te vendo inteiro. Afaste os braços do corpo, com as palmas viradas para as coxas, e afaste os pés.', t, true);
    }
    if (e === 'posicao' || e === 'frente') {
      const p = enq.ok ? poseFrente(m, P, lm, enq) : enq;
      if (!p.ok) { if (e === 'frente') irPara('posicao'); return Instr.definir(p.chave, p.msg, t); }
      if (e === 'posicao') { irPara('frente'); return Instr.definir('paradoFrente', 'Perfeito. Fique parado assim.', t, true); }
      if (!capturar(m, lm, mov, t, () => M.analisar(m, lm, 'frente'))) return;
      S.frente = M.agregar(S.capt);
      S.razaoFrente = S.frente && S.frente.razaoOmbros;
      S.imgFrente = { mask: mask.slice(), W, H };
      bipe(880, 0.2); irPara('pescocoFrente');
      return Instr.definir('pescocoFrente', 'Frente pronta! Agora, sem mexer o corpo, olhe para cima, para o teto.', t, true);
    }
    // Pescoço: cabeça para cima (a barba e o queixo saem da frente do pescoço). Régua: ombro → tornozelo.
    if (e === 'pescocoFrente' || e === 'pescocoLado') {
      const vista = e === 'pescocoFrente' ? 'frente' : 'lado';
      if (S.etapaDesde == null) S.etapaDesde = t;
      const seguir = () => {
        if (e === 'pescocoFrente') { irPara('girar1'); return Instr.definir('girar1', 'Pode olhar para frente. Agora gire para a sua esquerda, até ficar de lado para mim.', t, true); }
        irPara('umBraco1');
        return Instr.definir('umBraco1', 'Pode olhar para frente. Agora levante apenas o braço ' + nomeLado(S.perto1) + ' para frente, na altura do ombro, com o polegar para cima.', t, true);
      };
      if (t - S.etapaDesde > PESCOCO_MAX_MS) { S.pescoco[vista] = null; return seguir(); }
      const Tn = Math.abs((P.HIP_L.y + P.HIP_R.y) / 2 - (P.SH_L.y + P.SH_R.y) / 2) || 1;
      if (!M.olhandoParaCima(P, Tn)) { if (S.capt.length) { S.capt = []; progresso(0); } return Instr.definir('olheCima_' + vista, e === 'pescocoFrente' ? 'Olhe para cima, para o teto, sem mexer o corpo.' : 'Abaixe os braços e olhe para cima, para o teto.', t); }
      if (!capturar(m, lm, mov, t, () => M.pescocoCabecaParaCima(m, lm, vista), N_PESCOCO)) return;
      S.pescoco[vista] = M.mediana(S.capt.map(a => a.w));
      bipe(760, 0.12);
      return seguir();
    }
    if (!enq.ok) { if (CAPTURA[e]) { S.capt = []; progresso(0); } return Instr.definir(enq.chave, enq.msg, t); }
    const T = enq.T, lp = M.ladoPerto(P, T);

    if (e === 'girar1') {
      if (!deLado(P, T) || !lp) return Instr.definir('girarMais', 'Continue girando devagar até ficar de lado.', t);
      S.perto1 = lp; irPara('bracos2');
      return Instr.definir('bracos2', 'Isso. Agora estique os dois braços para frente, na altura dos ombros, com as palmas viradas uma para a outra. Deixe os pés alinhados, um ao lado do outro.', t, true);
    }
    if (e === 'bracos2' || e === 'lado1') {
      const perto = sufixo(S.perto1), longe = sufixo(outro(S.perto1));
      let erro = null;
      if (!deLado(P, T) || lp !== S.perto1) erro = ['voltarLado', 'Fique de lado para mim, como antes.'];
      else if (!M.estaLevantado(P, perto, T) && !M.estaLevantado(P, longe, T)) erro = ['bracosFrente', 'Estique os dois braços para frente, na altura dos ombros.'];
      else if (caido(P, longe, T) && P['WR' + longe].v >= 0.75) erro = ['outroBraco', 'Levante também o braço ' + nomeLado(outro(S.perto1)) + ' para frente.'];
      else if (abaixoDoOmbro(P, M.estaLevantado(P, perto, T) ? perto : longe, T)) erro = ['bracosAltura', MSG_ALTURA];
      else erro = maosDeLado(m, P, T);
      if (erro) { if (e === 'lado1') irPara('bracos2'); return Instr.definir(erro[0], erro[1], t); }
      if (e === 'bracos2') { irPara('lado1'); return Instr.definir('paradoLado', 'Muito bem. Fique parado assim.', t, true); }
      if (!capturar(m, lm, mov, t, () => M.analisar(m, lm, 'lado'))) return;
      S.lado = M.agregar(S.capt);
      S.imgLado = { mask: mask.slice(), W, H };
      bipe(880, 0.2); irPara('pescocoLado');
      return Instr.definir('pescocoLado', 'Muito bem. Agora abaixe os braços e olhe para cima, para o teto.', t, true);
    }
    if (e === 'umBraco1' || e === 'umBraco2') {
      const alvo = e === 'umBraco1' ? S.perto1 : outro(S.perto1);
      const perto = sufixo(alvo), longe = sufixo(outro(alvo));
      let erro = null;
      if (!deLado(P, T) || lp !== alvo) erro = e === 'umBraco1' ? ['voltarLado', 'Fique de lado para mim, como antes.'] : ['girar2', 'Vire para o outro lado, até ficar com o lado ' + nomeLado(alvo) + ' para mim.'];
      else if (!M.estaLevantado(P, perto, T) && !M.estaLevantado(P, longe, T)) erro = ['umFrente_' + alvo, 'Levante apenas o braço ' + nomeLado(alvo) + ' para frente, na altura do ombro.'];
      // o braço do outro lado fica escondido atrás do corpo: só reclama dele no 1º braço e se estiver bem visível
      else if (e === 'umBraco1' && M.estaLevantado(P, longe, T) && P['WR' + longe].v >= 0.75) erro = ['abaixe_' + alvo, 'Abaixe o braço ' + nomeLado(outro(alvo)) + ' e deixe apenas o ' + nomeLado(alvo) + ' esticado.'];
      else if (abaixoDoOmbro(P, M.estaLevantado(P, perto, T) ? perto : longe, T)) erro = ['bracoAltura', 'Levante um pouco mais o braço, até a altura do ombro.'];
      else if (M.polegarParaCima(P, M.estaLevantado(P, perto, T) ? perto : longe, T) === false) erro = ['polegar', 'Vire a mão de lado, com o polegar para cima.'];
      else erro = maosDeLado(m, P, T);
      if (erro) { if (S.capt.length) { S.capt = []; progresso(0); } return Instr.definir(erro[0], erro[1], t); }
      if (!capturar(m, lm, mov, t, () => M.analisar(m, lm, 'braco'))) return;
      const ag = M.agregar(S.capt);
      S.bracos[alvo] = ag ? { vista: 'braco', esc: ag.esc, ladoPerto: ag.ladoPerto, quadros: ag.quadros, avisos: ag.avisos } : null;
      bipe(e === 'umBraco1' ? 880 : 990, 0.25);
      if (e === 'umBraco1') {
        irPara('girar2');
        return Instr.definir('girar2', 'Braço ' + nomeLado(alvo) + ' pronto! Agora vire para o outro lado, até ficar com o lado ' + nomeLado(outro(alvo)) + ' para mim.', t, true);
      }
      irPara('pronto');
      Instr.definir('pronto', 'Escaneamento concluído. Pode voltar para o celular.', t, true);
      concluir();
      return;
    }
    if (e === 'girar2') {
      const alvo = outro(S.perto1);
      if (!deLado(P, T) || lp !== alvo) return Instr.definir('girar2', 'Vire para o outro lado, até ficar com o lado ' + nomeLado(alvo) + ' para mim.', t);
      irPara('umBraco2');
      return Instr.definir('umBraco2', 'Agora levante apenas o braço ' + nomeLado(alvo) + ' para frente, na altura do ombro, com o polegar para cima.', t, true);
    }
  }

  // Junta quadros só enquanto a pessoa está parada. Retorna true quando completou.
  function capturar(m, lm, mov, t, analisar, n) {
    n = n || N_CAPTURAS;
    if (mov > 0.02) {
      if (S.capt.length) { S.capt = []; progresso(0); }
      S.paradoDesde = null;
      Instr.definir('parado_' + S.estado, 'Fique parado, por favor.', t);
      return false;
    }
    if (S.paradoDesde == null) S.paradoDesde = t;
    if (t - S.paradoDesde < 500) return false;
    const a = analisar();
    if (a.ok) { S.capt.push(a); S.falhas = 0; }
    else if (++S.falhas >= 8) Instr.definir('fundo', 'Não estou conseguindo separar seu corpo do fundo. Tente um fundo mais liso, com mais luz, e roupa de cor diferente da parede.', t);
    progresso(S.capt.length / n);
    return S.capt.length >= n;
  }

  // ---------- desenho ----------
  let ovCtx = null, ovImg = null;
  const OSSOS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [28, 30]];
  function desenharOverlay(lm, mask, W, H) {
    const cv = $('#overlay');
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; ovImg = null; }
    ovCtx = ovCtx || cv.getContext('2d');
    ovCtx.clearRect(0, 0, W, H);
    if (!lm || !mask) return;
    if (!ovImg) ovImg = ovCtx.createImageData(W, H);
    const d = ovImg.data;
    for (let i = 0, j = 0; i < mask.length; i++, j += 4) { d[j] = 154; d[j + 1] = 95; d[j + 2] = 208; d[j + 3] = mask[i] * 0.35; }
    ovCtx.putImageData(ovImg, 0, 0);
    ovCtx.strokeStyle = '#99CC33'; ovCtx.lineWidth = 3; ovCtx.lineCap = 'round';
    for (const [a, b] of OSSOS) {
      if ((lm[a].visibility ?? 1) < 0.5 || (lm[b].visibility ?? 1) < 0.5) continue;
      ovCtx.beginPath(); ovCtx.moveTo(lm[a].x * W, lm[a].y * H); ovCtx.lineTo(lm[b].x * W, lm[b].y * H); ovCtx.stroke();
    }
  }
  // Silhueta (nunca a foto) em PNG, resolução cheia, para o histórico.
  function silhuetaBlob(sil) {
    return new Promise(ok => {
      if (!sil) return ok(null);
      const c = document.createElement('canvas'); c.width = sil.W; c.height = sil.H;
      const x = c.getContext('2d'), img = x.createImageData(sil.W, sil.H);
      for (let i = 0, j = 0; i < sil.mask.length; i++, j += 4) { img.data[j] = 100; img.data[j + 1] = 42; img.data[j + 2] = 144; img.data[j + 3] = sil.mask[i]; }
      x.putImageData(img, 0, 0);
      c.toBlob(b => ok(b), 'image/png');
    });
  }

  // ---------- diagnóstico (só pontos e silhueta, nunca a foto) ----------
  const Diag = {
    quadros: [], ultimo: -1e9,
    registrar(lm, mask, W, H, t) {
      if (t - this.ultimo < 500) return;
      this.ultimo = t;
      let png = null;
      try {
        if (mask) {
          const c = document.createElement('canvas'); c.width = W; c.height = H;
          const x = c.getContext('2d'), img = x.createImageData(W, H);
          for (let i = 0, j = 0; i < mask.length; i++, j += 4) { img.data[j] = img.data[j + 1] = img.data[j + 2] = mask[i]; img.data[j + 3] = 255; }
          x.putImageData(img, 0, 0);
          const c2 = document.createElement('canvas'); c2.width = Math.round(W / 2); c2.height = Math.round(H / 2);
          c2.getContext('2d').drawImage(c, 0, 0, c2.width, c2.height); png = c2.toDataURL('image/png');
        }
      } catch (e) { }
      this.quadros.push({
        t: Math.round(t), estado: S && S.estado, instrucao: Instr.chave, W, H,
        pontos: lm ? lm.map(p => [+p.x.toFixed(4), +p.y.toFixed(4), +(p.visibility == null ? 1 : p.visibility).toFixed(2)]) : null,
        mascara: png
      });
      if (this.quadros.length > 12) this.quadros.shift();
    },
    exportar() {
      const v = $('#video'); let conf = null;
      try { conf = stream && stream.getVideoTracks()[0].getSettings(); } catch (e) { }
      const d = {
        tipo: 'anatoscan-diagnostico', versao: APP_VERSION, data: new Date().toISOString(), navegador: navigator.userAgent,
        tela: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, orientacao: screen.orientation && screen.orientation.type },
        camera: { tentativas: tentativasCamera, video: { w: v.videoWidth, h: v.videoHeight }, configuracao: conf },
        quadros: this.quadros
      };
      baixar(new Blob([JSON.stringify(d)], { type: 'application/json' }), 'anatoscan-diagnostico-' + d.data.slice(0, 19).replace(/[:T]/g, '-') + '.json');
      toast('Diagnóstico salvo. Me envie esse arquivo.');
    }
  };
  function baixar(blob, nome) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = nome;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  // ---------- câmera + MediaPipe ----------
  // O celular fica em pé (retrato). Na 1ª vez testamos as configurações da câmera e guardamos a que funcionou.
  let stream = null, pose = null, rodando = false, procCanvas = null, procCtx = null, canalAlfa = null, W = 0, H = 0;
  let quadro = null, qCtx = null;
  const tentativasCamera = [];
  const QUADRO_MAX = 1280;
  const CANDIDATOS_CAMERA = [
    { aspectRatio: { ideal: 9 / 16 }, width: { ideal: 1080 }, height: { ideal: 1920 } },
    { width: { ideal: 720 }, height: { ideal: 1280 } },
    { width: { ideal: 1440 }, height: { ideal: 1920 } },
    { width: { ideal: 1280 }, height: { ideal: 720 } },
    {}
  ];
  const telaEmPe = () => window.innerHeight >= window.innerWidth;
  function pararStream(s) { try { s.getTracks().forEach(tr => tr.stop()); } catch (e) { } }
  function carregarScript(src) {
    return new Promise((ok, falha) => {
      const s = document.createElement('script'); s.src = src; s.onload = ok;
      s.onerror = () => falha(new Error('Não consegui carregar ' + src)); document.head.appendChild(s);
    });
  }
  function medirStream(s) {
    return new Promise(ok => {
      const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = s;
      let feito = false;
      const fim = () => { if (feito) return; feito = true; const r = { w: v.videoWidth, h: v.videoHeight }; v.srcObject = null; ok(r); };
      v.onloadeddata = () => setTimeout(fim, 300);
      v.play().catch(() => { });
      setTimeout(fim, 2500);
    });
  }
  async function abrirStreamEmPe() {
    const querEmPe = telaEmPe();
    const lembrado = cfg.camCfg[cfg.camera];
    const ordem = CANDIDATOS_CAMERA.map((c, i) => i);
    if (lembrado != null && lembrado < CANDIDATOS_CAMERA.length) { ordem.splice(ordem.indexOf(lembrado), 1); ordem.unshift(lembrado); }
    let reserva = null;
    tentativasCamera.length = 0;
    for (const i of ordem) {
      const c = CANDIDATOS_CAMERA[i];
      let s;
      try { s = await navigator.mediaDevices.getUserMedia({ audio: false, video: Object.assign({ facingMode: cfg.camera }, c) }); }
      catch (e) {
        tentativasCamera.push({ pedido: c, erro: e && e.name });
        if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
        continue;
      }
      const d = await medirStream(s);
      tentativasCamera.push({ pedido: c, w: d.w, h: d.h });
      if (!querEmPe || d.h > d.w) {
        if (reserva) pararStream(reserva.s);
        if (cfg.camCfg[cfg.camera] !== i) { cfg.camCfg = Object.assign({}, cfg.camCfg, { [cfg.camera]: i }); gravarJSON(LS_CFG, cfg); }
        return { s, w: d.w, h: d.h };
      }
      if (!reserva || d.h > reserva.h) { if (reserva) pararStream(reserva.s); reserva = { s, w: d.w, h: d.h, i }; }
      else pararStream(s);
    }
    if (!reserva) throw new Error('camera');
    return reserva;
  }
  function prepararQuadro() {
    const v = $('#video'), vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return false;
    const e = Math.min(1, QUADRO_MAX / Math.max(vw, vh)), qW = Math.round(vw * e), qH = Math.round(vh * e);
    if (!quadro) { quadro = $('#quadro'); qCtx = quadro.getContext('2d'); }
    if (quadro.width !== qW || quadro.height !== qH) { quadro.width = qW; quadro.height = qH; }
    const nW = Math.round(PROC_ALTURA * qW / qH);
    if (!procCanvas || nW !== W) {
      H = PROC_ALTURA; W = nW;
      procCanvas = document.createElement('canvas'); procCanvas.width = W; procCanvas.height = H;
      procCtx = procCanvas.getContext('2d', { willReadFrequently: true });
      $('#infoCam').textContent = 'Câmera ' + vw + '×' + vh + (vh > vw ? ' · em pé' : ' · deitada');
      $('#avisoCam').style.display = (telaEmPe() && vw > vh) ? '' : 'none';
    }
    return true;
  }
  async function iniciarCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Este navegador não libera a câmera. Abra pelo endereço https do app.');
    let r;
    try { r = await abrirStreamEmPe(); }
    catch (e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw new Error('A câmera foi bloqueada. Libere a permissão da câmera para este site e tente de novo.');
      throw new Error('Não consegui abrir a câmera.');
    }
    stream = r.s;
    const v = $('#video'); v.srcObject = stream;
    await v.play().catch(() => { });
    await new Promise(ok => { if (v.videoWidth) ok(); else v.onloadedmetadata = () => ok(); });
    $('#palco').classList.toggle('espelho', cfg.camera === 'user');
    procCanvas = null; prepararQuadro();
  }
  async function iniciarDetector() {
    $('#txtCarregando').textContent = 'Carregando o detector de corpo… (só na primeira vez demora mais)';
    if (!window.Pose) await carregarScript('vendor/pose/pose.js');
    pose = new window.Pose({ locateFile: f => 'vendor/pose/' + f });
    pose.setOptions({ modelComplexity: 1, smoothLandmarks: true, enableSegmentation: true, smoothSegmentation: true, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
    pose.onResults(aoResultado);
    await pose.initialize();
  }
  function aoResultado(res) {
    const t = performance.now();
    const lm = res.poseLandmarks || null;
    if (!lm || !res.segmentationMask) { processarQuadro(null, null, W, H, t); return; }
    procCtx.clearRect(0, 0, W, H);
    procCtx.drawImage(res.segmentationMask, 0, 0, W, H);
    const d = procCtx.getImageData(0, 0, W, H).data;
    if (canalAlfa === null) {
      let minA = 255; for (let i = 3; i < d.length; i += 4) if (d[i] < minA) { minA = d[i]; if (minA < 255) break; }
      canalAlfa = minA < 255;
    }
    const off = canalAlfa ? 3 : 0, mask = new Uint8Array(W * H);
    for (let i = 0, j = off; i < mask.length; i++, j += 4) mask[i] = d[j];
    processarQuadro(lm, mask, W, H, t);
  }
  async function laco() {
    if (!rodando) return;
    const v = $('#video');
    if (v.readyState >= 2 && prepararQuadro()) {
      qCtx.drawImage(v, 0, 0, quadro.width, quadro.height);
      try { await pose.send({ image: quadro }); } catch (e) { console.error(e); }
    }
    if (rodando) requestAnimationFrame(laco);
  }
  function pararCamera() {
    rodando = false;
    if (stream) { stream.getTracks().forEach(tr => tr.stop()); stream = null; }
    try { speechSynthesis.cancel(); } catch (e) { }
  }

  async function comecar() {
    const alt = parseFloat(String($('#altura').value).replace(',', '.'));
    if (!(alt >= 100 && alt <= 230)) { $('#erroInicio').textContent = 'Informe sua altura em centímetros (entre 100 e 230).'; return; }
    const toque = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
    if (toque && !telaEmPe()) { $('#erroInicio').textContent = 'Coloque o celular em pé (na vertical) para começar.'; return; }
    $('#erroInicio').textContent = '';
    try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('portrait').catch(() => { }); } catch (e) { }
    cfg.alturaCm = alt;
    if (!gravarJSON(LS_CFG, cfg)) toast('Atenção: não consegui salvar suas configurações neste aparelho.', true);
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { }
    try { if (window.DeviceOrientationEvent && DeviceOrientationEvent.requestPermission) DeviceOrientationEvent.requestPermission().catch(() => { }); } catch (e) { }
    pedirPersistencia();
    S = novoEstado(); Instr.zerar(); canalAlfa = null; Diag.quadros = [];
    mostrarTela('telaScanner'); irPara('preparar');
    $('#instrucao').textContent = 'Prepare o local';
    mostrarNivel();
    if (MODO_TESTE) { $('#carregando').style.display = 'none'; return; }
    $('#carregando').style.display = 'flex'; $('.giro').style.display = '';
    try {
      $('#txtCarregando').textContent = 'Abrindo a câmera…';
      await iniciarCamera();
      await iniciarDetector();
      $('#carregando').style.display = 'none';
      rodando = true; laco();
    } catch (e) {
      pararCamera();
      $('#carregando').style.display = 'flex';
      $('#txtCarregando').innerHTML = '';
      const p = document.createElement('div'); p.textContent = e.message || String(e);
      const b = document.createElement('button'); b.className = 'btn sec'; b.textContent = 'Voltar'; b.onclick = cancelar;
      $('#txtCarregando').append(p, b);
      $('.giro').style.display = 'none';
    }
  }
  $('#btnProntoPrep').addEventListener('click', () => {
    if (!S || S.estado !== 'preparar') return;
    try { if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume(); } catch (e) { }
    S.inclinacaoInicial = inclinacaoAtual();
    irPara('contagem');
    $('#instrucao').textContent = 'Vá para o seu lugar…';
    Voz.falar('Vá para o seu lugar. Vou começar em ' + Math.round(CONTAGEM_MS / 1000) + ' segundos.');
  });
  function cancelar() {
    pararCamera(); S = null;
    $('.giro').style.display = '';
    if (history.state && history.state.tela === 'telaScanner') { history.back(); return; }
    mostrarTela('telaInicio', 'trocar'); atualizarInicio();
  }

  // ---------- resultado ----------
  let atual = null;      // escaneamento aberto
  const urls = {};       // URLs das imagens abertas
  async function concluir() {
    pararCamera();
    const rec = { id: novoId(), data: new Date().toISOString(), alturaCm: cfg.alturaCm, versao: APP_VERSION,
      frente: S.frente, lado: S.lado, bracos: S.bracos, pescoco: S.pescoco,
      inclinacao: S.inclinacoes.length ? S.inclinacoes.slice().sort((a, b) => a - b)[S.inclinacoes.length >> 1] : (S.inclinacaoInicial != null ? S.inclinacaoInicial : null), imgFrente: await silhuetaBlob(S.imgFrente), imgLado: await silhuetaBlob(S.imgLado) };
    atual = rec;
    try { await Hist.salvar(rec); }
    catch (e) { toast('ERRO: não consegui salvar este escaneamento no aparelho. Exporte as medidas agora para não perder.', true); }
    setTimeout(() => mostrarResultado('trocar'), MODO_TESTE ? 0 : 1200);
  }

  const ROTULOS = [
    ['pescoco', 'Pescoço', 'baixa'], ['peito', 'Peito (tórax)'], ['cintura', 'Cintura (parte mais fina)'], ['abdomen', 'Abdômen (altura do umbigo)'], ['quadril', 'Quadril'],
    ['braco_dir', 'Braço direito'], ['braco_esq', 'Braço esquerdo'],
    ['antebraco_dir', 'Antebraço direito'], ['antebraco_esq', 'Antebraço esquerdo'],
    ['punho_dir', 'Punho direito', 'baixa'], ['punho_esq', 'Punho esquerdo', 'baixa'],
    ['coxa_dir', 'Coxa direita'], ['coxa_esq', 'Coxa esquerda'],
    ['panturrilha_dir', 'Panturrilha direita'], ['panturrilha_esq', 'Panturrilha esquerda'],
    ['tornozelo_dir', 'Tornozelo direito', 'baixa'], ['tornozelo_esq', 'Tornozelo esquerdo', 'baixa']
  ];
  const ROT_COMP = [['larguraOmbros', 'Largura dos ombros'], ['larguraQuadril', 'Largura do quadril'], ['tronco', 'Tronco (ombro ao quadril)'],
    ['braco', 'Braço (ombro ao cotovelo)'], ['antebraco', 'Antebraço (cotovelo ao punho)'], ['coxa', 'Coxa (quadril ao joelho)'], ['perna', 'Perna (joelho ao tornozelo)']];
  const AVISOS = {
    bracoEncostado: 'Os braços encostaram no corpo. Medi o braço pelo lado de fora e cortei o tronco na borda do braço, mas com os braços mais afastados fica mais preciso.',
    coxasEncostadas: 'As coxas estavam encostadas: medi cada uma até o meio do corpo. Afastando mais os pés fica mais preciso.',
    semLado: 'A vista de lado não foi capturada: as medidas do tronco ficaram incompletas.',
    ladoIncompleto: 'Você talvez não estivesse totalmente de lado. Peito, cintura e quadril podem ter ficado imprecisos.',
    peitoCoberto: 'Na foto de lado, os braços ficaram na frente do peito e não deu para medir o peito. No próximo, estique os braços na altura dos ombros.'
  };
  const fmt = v => (v == null ? '—' : String(v).replace('.', ','));
  const calcular = rec => M.calcular(rec.frente, rec.lado, rec.alturaCm, cfg.calibracao, { bracos: rec.bracos || {}, pescoco: rec.pescoco || {} });

  function mostrarResultado(modo) {
    if (!atual || !atual.frente) return;
    mostrarTela('telaResultado', modo);
    $('#alturaRes').value = atual.alturaCm;
    $('#dataResultado').textContent = new Date(atual.data).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    renderMedidas();
    desenharMiniaturas();
  }

  function renderMedidas() {
    const r = calcular(atual);
    atual._calc = r;
    const av = $('#avisos'); av.innerHTML = '';
    const lista = r.avisos.map(a => AVISOS[a] || a);
    if (atual.inclinacao != null && atual.inclinacao > 6) lista.push('O celular estava inclinado ' + Math.round(atual.inclinacao) + '° durante o escaneamento. Com ele reto (até 5°) as medidas ficam mais precisas.');
    if (lista.length) lista.forEach(a => { const d = document.createElement('div'); d.className = 'aviso'; d.textContent = a; av.appendChild(d); });
    else { const d = document.createElement('div'); d.className = 'ok-msg'; d.textContent = 'Escaneamento sem problemas detectados.'; av.appendChild(d); }

    const lc = $('#listaCirc');
    const fitas = Object.assign({}, atual.fitas || {}); lc.querySelectorAll('input[data-k]').forEach(i => { if (i.value !== '') fitas[i.dataset.k] = i.value; });
    lc.innerHTML = '';
    for (const [k, nome, prec] of ROTULOS) {
      const c = r.circ[k];
      const soFrente = c && c.metodo && c.metodo.startsWith('frente (');
      const el = document.createElement('div'); el.className = 'med';
      const chip = (prec === 'baixa' ? '<span class="chip baixa">precisão baixa</span>' : '') +
        (soFrente ? '<span class="chip media">só de frente</span>' : '') +
        (c && c.fator ? '<span class="chip calib">calibrado</span>' : '') +
        (c && c.naoConfiavel ? '<span class="chip ruim">não confiável</span>' : '') +
        (c && c.ladosDiferentes ? '<span class="chip baixa">conferir lados</span>' : '');
      el.innerHTML = `<div class="l1"><div class="nome">${nome}${chip}</div><div class="val">${fmt(c && c.cm)} <small>cm</small></div></div>` +
        `<div class="info">${c && c.naoConfiavel ? `a leitura deu ${fmt(c.cmLido)} cm, fora do possível para o corpo — refaça o escaneamento` : c ? (c.profundidade != null ? `largura ${fmt(c.largura)} × profundidade ${fmt(c.profundidade)} cm` : `largura ${fmt(c.largura)} cm, considerando seção redonda`) : 'não foi possível medir'}</div>` +
        `<div class="fita">Fita métrica: <input type="number" inputmode="decimal" step="0.1" data-k="${k}" placeholder="cm"> <span class="dif" data-d="${k}"></span></div>` +
        `<div class="acoesCal"><button class="cal" data-cal="${k}" style="display:none">Calibrar com a fita</button>` +
        (c && c.fator ? `<button class="cal rem" data-rem="${k}">Remover calibração</button>` : '') + `</div>`;
      lc.appendChild(el);
      const inp = el.querySelector('input'); inp.value = fitas[k] || '';
      const atualizar = () => {
        const v = parseFloat(String(inp.value).replace(',', '.')), sp = el.querySelector('.dif');
        if (!(v > 0) || !c || c.cm == null) { sp.textContent = ''; return; }
        const d = c.cm - v, pct = Math.abs(d) / v * 100;
        sp.className = 'dif ' + (pct <= 3 ? 'bom' : pct <= 7 ? 'medio' : 'ruim');
        sp.textContent = (d > 0 ? '+' : '') + fmt(Math.round(d * 10) / 10) + ' cm (' + fmt(Math.round(pct * 10) / 10) + '%)';
      };
      inp.addEventListener('input', atualizar); atualizar();
      inp.addEventListener('input', () => guardarFita(k, inp.value));
      const btnCal = el.querySelector('[data-cal]');
      const mostrarCal = () => { const v = parseFloat(String(inp.value).replace(',', '.')); btnCal.style.display = (v > 0 && c && c.cm != null && Math.abs(c.cm - v) >= 0.2) ? '' : 'none'; };
      inp.addEventListener('input', mostrarCal); mostrarCal();
      btnCal.addEventListener('click', () => calibrar(k, c, parseFloat(String(inp.value).replace(',', '.'))));
      const btnRem = el.querySelector('[data-rem]');
      if (btnRem) btnRem.addEventListener('click', () => removerCalibracao(k));
    }
    const lp = $('#listaComp'); lp.innerHTML = '';
    for (const [k, nome] of ROT_COMP) {
      const el = document.createElement('div'); el.className = 'med';
      el.innerHTML = `<div class="l1"><div class="nome">${nome}</div><div class="val">${fmt(r.comp[k])} <small>cm</small></div></div>`;
      lp.appendChild(el);
    }
  }

  // Valores da fita ficam salvos junto com o escaneamento (não se perdem ao fechar o app).
  let fitaTimer = null;
  function guardarFita(k, v) {
    if (!atual) return;
    atual.fitas = Object.assign({}, atual.fitas || {});
    if (v === '' || v == null) delete atual.fitas[k]; else atual.fitas[k] = v;
    clearTimeout(fitaTimer);
    const rec = atual;
    fitaTimer = setTimeout(async () => {
      try { const c = Object.assign({}, rec); delete c._calc; await Hist.salvar(c); }
      catch (e) { toast('ERRO: não consegui salvar o valor da fita neste aparelho.', true); }
    }, 500);
  }

  // Calibração pessoal: fator = fita ÷ valor bruto do scanner, por tipo de medida (vale para os dois lados).
  const baseMedida = k => k.replace(/_(dir|esq)$/, '');
  function calibrar(k, c, fita) {
    if (!c || !(fita > 0)) return;
    const f = fita / c.cmBruto;
    if (f < 0.8 || f > 1.25) {
      toast('Diferença grande demais (' + fmt(Math.round((c.cmBruto / fita - 1) * 1000) / 10) + '%) para calibrar. Isso indica erro no escaneamento: refaça com os braços afastados e os pés afastados.', true);
      return;
    }
    cfg.calibracao = Object.assign({}, cfg.calibracao || {}, { [baseMedida(k)]: Math.round(f * 10000) / 10000 });
    if (!gravarJSON(LS_CFG, cfg)) { toast('ERRO: não consegui salvar a calibração.', true); return; }
    renderMedidas(); toast('Calibrado. Vale para os próximos escaneamentos também.');
  }
  function removerCalibracao(k) {
    const c2 = Object.assign({}, cfg.calibracao || {}); delete c2[baseMedida(k)]; cfg.calibracao = c2;
    if (!gravarJSON(LS_CFG, cfg)) { toast('ERRO: não consegui salvar.', true); return; }
    renderMedidas(); toast('Calibração removida.');
  }

  // ---------- silhuetas: recortadas no corpo, com linhas e valores ----------
  const imgCache = new WeakMap();
  function imgDe(blob) {
    if (!blob) return Promise.resolve(null);
    if (!imgCache.has(blob)) imgCache.set(blob, new Promise(ok => {
      const u = URL.createObjectURL(blob), im = new Image();
      im.onload = () => { ok(im); URL.revokeObjectURL(u); }; im.onerror = () => { ok(null); URL.revokeObjectURL(u); };
      im.src = u;
    }));
    return imgCache.get(blob);
  }
  const NOME_T = { peito: 'Peito', cintura: 'Cintura', abdomen: 'Abdômen', quadril: 'Quadril' };
  // Monta a cena de uma vista: imagem, retângulo do corpo e linhas com o texto de cada medida.
  async function cena(rec, campo, ag, vista) {
    if (!rec || !ag || !ag.desenho) return null;
    const D = ag.desenho, im = await imgDe(rec[campo]);
    let x0 = D.w, y0 = D.h, x1 = -1, y1 = -1;
    if (im) {
      const c = document.createElement('canvas'); c.width = D.w; c.height = D.h;
      const cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(im, 0, 0, D.w, D.h);
      const d = cx.getImageData(0, 0, D.w, D.h).data;
      for (let y = 0; y < D.h; y++) for (let x = 0; x < D.w; x++) if (d[(y * D.w + x) * 4 + 3] > 60) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < x0) { x0 = 0; y0 = 0; x1 = D.w - 1; y1 = D.h - 1; }
    const r = calcular(rec), niv = r.niveis || {}, circ = r.circ;
    const linhas = [];
    for (const nome of ['peito', 'cintura', 'abdomen', 'quadril']) {
      if (niv[nome] == null) continue;
      const L = D.linhas[M.idxDe(niv[nome])]; if (!L) continue;
      const c = circ[nome];
      linhas.push({ a: { x: L[0], y: L[2] }, b: { x: L[1], y: L[2] }, cor: '#99CC33', tronco: true, nome,
        texto: vista === 'frente' ? NOME_T[nome] + ' ' + fmt(c && c.cm) : NOME_T[nome] + ' · prof. ' + fmt(c && c.profundidade) });
    }
    if (D.pescocoIdx != null && D.linhas[D.pescocoIdx] && circ.pescoco && circ.pescoco.cm != null) {
      const L = D.linhas[D.pescocoIdx], cima = /cima/.test(circ.pescoco.metodo || '');
      const meioL = (L[0] + L[1]) / 2;
      // medido com a cabeça para cima: na foto normal não há linha (a barba cobre), só o valor
      linhas.push({ a: { x: cima ? meioL : L[0], y: L[2] }, b: { x: cima ? meioL : L[1], y: L[2] }, cor: '#99CC33', tronco: true,
        texto: vista === 'frente' ? 'Pescoço ' + fmt(circ.pescoco.cm) : 'Pescoço · prof. ' + fmt(circ.pescoco.profundidade) });
    }
    for (const k in D.membros) {
      const p = D.membros[k]; if (!p || !p.a) continue;
      let texto;
      if (vista === 'frente') { const c = circ[k]; texto = fmt(c && c.cm); }
      else { const c = circ[k + '_' + (ag.ladoPerto || 'dir')]; texto = 'prof. ' + fmt(c && c.profundidade); }
      linhas.push({ a: p.a, b: p.b, cor: '#FF9901', texto });
    }
    // centro do tronco (para alinhar a sobreposição)
    const iq = niv.quadril != null ? M.idxDe(niv.quadril) : null, Lq = iq != null ? D.linhas[iq] : null;
    const centro = Lq ? (Lq[0] + Lq[1]) / 2 : (x0 + x1) / 2;
    return { im, D, box: { x0, y0, x1, y1 }, linhas, centro, espelho: cfg.camera === 'user', vista };
  }
  function caixaArredondada(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r); ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r); ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r); ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r); ctx.closePath();
  }
  // Rótulo em "pílula". ocupados = áreas já usadas: se bater, tenta acima/abaixo até achar espaço livre.
  function rotulo(ctx, t, x, y, fs, cor, W, H, ocupados) {
    const w = ctx.measureText(t).width + fs * 0.9, h = fs * 1.5;
    const X = Math.min(Math.max(x - w / 2, 2), W - w - 2);
    let Y = Math.min(Math.max(y - h / 2, 2), H - h - 2);
    if (ocupados) {
      const bate = yy => ocupados.some(o => X < o.x + o.w + 2 && X + w + 2 > o.x && yy < o.y + o.h + 2 && yy + h + 2 > o.y);
      const base = Y;
      for (let k = 1; k <= 8 && bate(Y); k++) Y = Math.min(Math.max(base + (k % 2 ? -1 : 1) * Math.ceil(k / 2) * (h + 3), 2), H - h - 2);
      ocupados.push({ x: X, y: Y, w, h });
    }
    ctx.fillStyle = 'rgba(13,10,16,0.85)'; caixaArredondada(ctx, X, Y, w, h, h / 2); ctx.fill();
    ctx.strokeStyle = cor; ctx.lineWidth = Math.max(1.5, fs / 9); ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillText(t, X + fs * 0.45, Y + h / 2 + fs * 0.05);
  }
  let ultimosRotulos = [];
  // Desenha a cena recortada no corpo, com a altura pedida (e rótulos, se pedido).
  function desenharCena(cv, cn, altura, comRotulos) {
    const ctx = cv.getContext('2d');
    if (!cn) { cv.width = 10; cv.height = 10; return; }
    const { D, box } = cn, hb = box.y1 - box.y0 + 1;
    const mgY = Math.round(hb * 0.04), mgX = Math.round(hb * (comRotulos ? 0.12 : 0.04));
    const x0 = Math.max(0, box.x0 - mgX), y0 = Math.max(0, box.y0 - mgY), x1 = Math.min(D.w, box.x1 + mgX + 1), y1 = Math.min(D.h, box.y1 + mgY + 1);
    const s = altura / (y1 - y0), W = Math.max(1, Math.round((x1 - x0) * s)), H = Math.round(altura);
    cv.width = W; cv.height = H;
    ctx.fillStyle = '#1b1522'; ctx.fillRect(0, 0, W, H);
    // a câmera frontal mostra espelhado: a silhueta também (o texto continua normal)
    const tx = x => { const v = (x - x0) * s; return cn.espelho ? W - v : v; }, ty = y => (y - y0) * s;
    ctx.save(); if (cn.espelho) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    if (cn.im) ctx.drawImage(cn.im, x0, y0, x1 - x0, y1 - y0, 0, 0, W, H);
    ctx.restore();
    ctx.lineCap = 'round'; ctx.lineWidth = Math.max(2, H / 220);
    for (const l of cn.linhas) { ctx.strokeStyle = l.cor; ctx.beginPath(); ctx.moveTo(tx(l.a.x), ty(l.a.y)); ctx.lineTo(tx(l.b.x), ty(l.b.y)); ctx.stroke(); }
    if (!comRotulos) return;
    const fs = Math.max(11, Math.round(H * 0.022));
    ctx.font = '700 ' + fs + 'px system-ui, -apple-system, Roboto, sans-serif';
    const meioX = tx(cn.centro), ocupados = [];
    for (const l of cn.linhas) {
      if (!l.texto) continue;
      const ax = tx(l.a.x), bx = tx(l.b.x), ay = ty(l.a.y), by = ty(l.b.y);
      let px, py;
      if (l.tronco) { px = (ax + bx) / 2; py = Math.min(ay, by) - fs * 0.95; }
      else { const fora = Math.abs(ax - meioX) > Math.abs(bx - meioX) ? [ax, ay] : [bx, by]; px = fora[0] + (fora[0] < meioX ? -1 : 1) * fs * 2.2; py = fora[1]; }
      rotulo(ctx, l.texto, px, py, fs, l.cor, W, H, ocupados);
      ultimosRotulos.push(l.texto);
    }
  }
  // Frente e lado na MESMA altura, uma sobre a outra (alinhadas pelo centro do quadril).
  function desenharJuntas(cv, cf, cl, altura) {
    const ctx = cv.getContext('2d');
    if (!cf || !cl) { cv.width = 10; cv.height = 10; return; }
    const prep = cn => {
      const hb = cn.box.y1 - cn.box.y0 + 1, s = altura * 0.92 / hb;
      const esq = (cn.centro - cn.box.x0) * s, dir = (cn.box.x1 - cn.centro) * s;
      return { cn, s, esq: cn.espelho ? dir : esq, dir: cn.espelho ? esq : dir };
    };
    const a = prep(cf), b = prep(cl);
    // largura pela vista de frente (o braço esticado da vista de lado pode ficar cortado)
    const meia = Math.max(a.esq, a.dir, altura * 0.2) + altura * 0.06;
    const W = Math.round(meia * 2), H = Math.round(altura);
    cv.width = W; cv.height = H;
    ctx.fillStyle = '#1b1522'; ctx.fillRect(0, 0, W, H);
    const topo = altura * 0.04;
    const pintar = (p, cor, alfa) => {
      const { cn, s } = p, tmp = document.createElement('canvas'); tmp.width = cn.D.w; tmp.height = cn.D.h;
      const t = tmp.getContext('2d'); if (cn.im) t.drawImage(cn.im, 0, 0, cn.D.w, cn.D.h);
      t.globalCompositeOperation = 'source-in'; t.fillStyle = cor; t.fillRect(0, 0, cn.D.w, cn.D.h);
      ctx.save(); ctx.globalAlpha = alfa;
      ctx.translate(W / 2, topo);
      if (cn.espelho) ctx.scale(-1, 1);
      ctx.drawImage(tmp, -cn.centro * s, -cn.box.y0 * s, cn.D.w * s, cn.D.h * s);
      ctx.restore();
    };
    pintar(a, '#7d3cb5', 0.75);
    pintar(b, '#99CC33', 0.45);
    // linhas e valores do tronco (largura de frente × profundidade de lado)
    const r = calcular(atual), fs = Math.max(11, Math.round(H * 0.02)), ocupados = [];
    ctx.font = '700 ' + fs + 'px system-ui, -apple-system, Roboto, sans-serif';
    for (const l of cf.linhas) {
      if (!l.tronco || !l.nome) continue;
      const y = topo + (l.a.y - cf.box.y0) * a.s, c = r.circ[l.nome];
      ctx.strokeStyle = '#ffffffaa'; ctx.lineWidth = Math.max(1.5, H / 300); ctx.setLineDash([6, 5]);
      ctx.beginPath(); ctx.moveTo(W * 0.04, y); ctx.lineTo(W * 0.96, y); ctx.stroke(); ctx.setLineDash([]);
      const t = NOME_T[l.nome] + ' ' + fmt(c && c.cm) + ' (' + fmt(c && c.largura) + ' × ' + fmt(c && c.profundidade) + ')';
      rotulo(ctx, t, W / 2, y - fs * 0.95, fs, '#99CC33', W, H, ocupados);
      ultimosRotulos.push(t);
    }
  }

  // Miniaturas no resultado (recortadas no corpo)
  async function desenharMiniaturas() {
    const rec = atual;
    const [cf, cl] = await Promise.all([cena(rec, 'imgFrente', rec.frente, 'frente'), cena(rec, 'imgLado', rec.lado, 'lado')]);
    if (rec !== atual) return;
    desenharCena($('#silFrente'), cf, 640, false);
    desenharCena($('#silLado'), cl, 640, false);
  }

  // Visor em tela cheia: arraste para o lado (Frente → Lado → Frente + Lado), com zoom
  let zoom = 1;
  const TITULOS = ['Frente', 'Lado', 'Frente + Lado'];
  async function abrirVisor(indice) {
    if (!atual) return;
    zoom = 1; aplicarZoom();
    $('#visor').style.display = 'flex';
    try { history.pushState({ tela: 'telaResultado', visor: true }, ''); } catch (e) { }
    ultimosRotulos = [];
    const alt = Math.round(Math.min(1600, Math.max(900, ($('#visorArea').clientHeight || 700) * (window.devicePixelRatio || 1))));
    const [cf, cl] = await Promise.all([cena(atual, 'imgFrente', atual.frente, 'frente'), cena(atual, 'imgLado', atual.lado, 'lado')]);
    desenharCena($('#vsFrente'), cf, alt, true);
    desenharCena($('#vsLado'), cl, alt, true);
    desenharJuntas($('#vsJuntas'), cf, cl, alt);
    const area = $('#visorArea');
    area.scrollLeft = indice * area.clientWidth;
    marcarSlide(indice);
  }
  function slideAtual() { const a = $('#visorArea'); return Math.round(a.scrollLeft / Math.max(1, a.clientWidth)); }
  function marcarSlide(i) {
    $('#visorTitulo').textContent = TITULOS[i] || '';
    document.querySelectorAll('#visorPontos i').forEach((el, k) => el.classList.toggle('on', k === i));
  }
  $('#visorArea').addEventListener('scroll', () => marcarSlide(slideAtual()), { passive: true });
  function aplicarZoom() {
    document.querySelectorAll('#visorArea canvas').forEach(c => {
      c.style.height = zoom > 1 ? (100 * zoom) + '%' : ''; c.style.maxHeight = zoom > 1 ? 'none' : ''; c.style.maxWidth = zoom > 1 ? 'none' : '';
    });
    document.querySelectorAll('#visorArea .slide').forEach(sl => sl.classList.toggle('zoom', zoom > 1));
  }
  $('#silFrente').addEventListener('click', () => abrirVisor(0));
  $('#silLado').addEventListener('click', () => abrirVisor(1));
  $('#zoomMais').addEventListener('click', () => { zoom = Math.min(4, zoom * 1.5); aplicarZoom(); });
  $('#zoomMenos').addEventListener('click', () => { zoom = Math.max(1, zoom / 1.5); if (zoom < 1.05) zoom = 1; aplicarZoom(); });
  function fecharVisor() {
    if ($('#visor').style.display === 'none') return;
    if (history.state && history.state.visor) history.back(); // o "voltar" fecha o visor
    else $('#visor').style.display = 'none';
  }
  $('#visorFechar').addEventListener('click', fecharVisor);
  $('#visorFechar2').addEventListener('click', fecharVisor);
  window.addEventListener('popstate', e => {
    const st = e.state || { tela: 'telaInicio' };
    if ($('#visor').style.display !== 'none' && !st.visor) { $('#visor').style.display = 'none'; return; }
    if (st.visor) return;
    if ($('#confirmar').style.display !== 'none') $('#confirmar').style.display = 'none';
    if (escaneando() && st.tela !== 'telaScanner') { pararCamera(); S = null; $('.giro').style.display = ''; }
    if (st.tela === 'telaResultado' && !atual) { mostrarTela('telaInicio', 'trocar'); atualizarInicio(); return; }
    if (st.tela === 'telaScanner') { mostrarTela('telaInicio', 'trocar'); atualizarInicio(); return; }
    if (st.tela === 'telaHistorico') { mostrarHistorico('voltando'); return; }
    if (st.tela === 'telaResultado') { mostrarResultado('voltando'); return; }
    mostrarTela('telaInicio', 'voltando'); atualizarInicio();
  });

  function dadosExportacao() {
    const r = calcular(atual);
    const circ = {}; for (const k in r.circ) circ[k] = r.circ[k] ? r.circ[k].cm : null;
    return {
      formato: 'anatomotion-medidas', versao: 1, origem: 'AnatoScan ' + APP_VERSION,
      data: atual.data, unidade: 'cm', alturaCm: atual.alturaCm,
      circunferencias: circ, comprimentos: r.comp, perfilTronco: r.perfilTronco, avisos: r.avisos,
      larguras: Object.fromEntries(Object.entries(r.circ).map(([k, c]) => [k, c ? c.largura : null])),
      profundidades: Object.fromEntries(Object.entries(r.circ).map(([k, c]) => [k, c && c.profundidade != null ? c.profundidade : null])),
      calibracao: Object.assign({}, cfg.calibracao || {})
    };
  }
  function exportar() {
    const dados = dadosExportacao();
    baixar(new Blob([JSON.stringify(dados, null, 2)], { type: 'application/json' }), 'anatomotion-medidas-' + dados.data.slice(0, 10) + '.json');
    toast('Arquivo gerado.');
  }
  async function copiar() {
    const d = dadosExportacao();
    const linhas = ['Medidas AnatoScan — ' + new Date(d.data).toLocaleDateString('pt-BR') + ' — altura ' + fmt(d.alturaCm) + ' cm'];
    for (const [k, nome] of ROTULOS) linhas.push(nome + ': ' + fmt(d.circunferencias[k]) + ' cm');
    try { await navigator.clipboard.writeText(linhas.join('\n')); toast('Medidas copiadas.'); }
    catch (e) { toast('Não consegui copiar neste navegador.', true); }
  }

  $('#alturaRes').addEventListener('input', async () => {
    const v = parseFloat(String($('#alturaRes').value).replace(',', '.'));
    if (!(v >= 100 && v <= 230)) { $('#erroAltura').textContent = 'Altura entre 100 e 230 cm.'; return; }
    $('#erroAltura').textContent = '';
    atual.alturaCm = v; cfg.alturaCm = v;
    renderMedidas();
    if (!gravarJSON(LS_CFG, cfg)) toast('Atenção: não consegui salvar a nova altura.', true);
    try { const c = Object.assign({}, atual); delete c._calc; await Hist.salvar(c); }
    catch (e) { toast('ERRO: não consegui salvar a nova altura neste escaneamento.', true); }
  });

  // ---------- confirmação ----------
  function confirmar(texto) {
    return new Promise(ok => {
      $('#confirmarTexto').textContent = texto; $('#confirmar').style.display = 'flex';
      const fim = v => { $('#confirmar').style.display = 'none'; $('#confSim').onclick = $('#confNao').onclick = null; ok(v); };
      $('#confSim').onclick = () => fim(true); $('#confNao').onclick = () => fim(false);
    });
  }

  // ---------- histórico: tela ----------
  async function mostrarHistorico(modo) {
    mostrarTela('telaHistorico', modo === 'voltando' || modo === 'trocar' ? modo : undefined);
    const lista = $('#listaHist'); lista.innerHTML = '';
    let recs = [];
    try { recs = await Hist.listar(); } catch (e) { lista.innerHTML = '<div class="vazio">Não consegui abrir o histórico neste navegador.</div>'; return; }
    if (!recs.length) { lista.innerHTML = '<div class="vazio">Nenhum escaneamento ainda.</div>'; return; }
    for (const rec of recs) {
      let r = null; try { r = calcular(rec); } catch (e) { }
      const v = k => (r && r.circ[k] && r.circ[k].cm != null ? fmt(r.circ[k].cm) : '—');
      const el = document.createElement('div'); el.className = 'hist';
      const img = document.createElement('canvas'); img.className = 'mini';
      cena(rec, 'imgFrente', rec.frente, 'frente').then(cn => desenharCena(img, cn, 192, false)).catch(() => { });
      const tx = document.createElement('div');
      tx.innerHTML = `<div class="t1">${new Date(rec.data).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</div>` +
        `<div class="t2">Peito ${v('peito')} · Abdômen ${v('abdomen')} · Quadril ${v('quadril')}<br>Braço D ${v('braco_dir')} · Coxa D ${v('coxa_dir')} · altura ${fmt(rec.alturaCm)} cm</div>`;
      el.append(img, tx);
      el.addEventListener('click', () => { atual = rec; mostrarResultado(); });
      lista.appendChild(el);
    }
  }
  async function fazerBackup() {
    let recs;
    try { recs = await Hist.listar(); } catch (e) { toast('ERRO: não consegui ler o histórico.', true); return; }
    const saida = [];
    for (const r of recs) {
      const c = Object.assign({}, r); delete c._calc;
      c.imgFrente = await blobParaDataURL(r.imgFrente); c.imgLado = await blobParaDataURL(r.imgLado);
      saida.push(c);
    }
    const d = { formato: 'anatoscan-backup', versao: 1, app: APP_VERSION, data: new Date().toISOString(), calibracao: cfg.calibracao || {}, escaneamentos: saida };
    baixar(new Blob([JSON.stringify(d)], { type: 'application/json' }), 'anatoscan-backup-' + d.data.slice(0, 10) + '.json');
    toast('Backup gerado com ' + saida.length + ' escaneamento(s).');
  }
  async function restaurar(arquivo) {
    let d;
    try { d = JSON.parse(await arquivo.text()); } catch (e) { toast('Arquivo inválido: não é um backup do AnatoScan.', true); return; }
    if (!d || d.formato !== 'anatoscan-backup' || !Array.isArray(d.escaneamentos)) { toast('Arquivo inválido: não é um backup do AnatoScan.', true); return; }
    let ok = 0, falha = 0;
    for (const e of d.escaneamentos) {
      if (!e || !e.id || !e.frente || !e.data) { falha++; continue; }
      const rec = Object.assign({}, e, { imgFrente: dataURLparaBlob(e.imgFrente), imgLado: dataURLparaBlob(e.imgLado) });
      try { await Hist.salvar(rec); ok++; } catch (er) { falha++; }
    }
    if (d.calibracao && !Object.keys(cfg.calibracao || {}).length) { cfg.calibracao = d.calibracao; gravarJSON(LS_CFG, cfg); }
    toast(falha ? `Restaurados ${ok}; ${falha} não puderam ser restaurados.` : `Restaurados ${ok} escaneamento(s).`, !!falha);
    mostrarHistorico('trocar');
  }
  async function excluirAtual() {
    if (!atual) return;
    if (!(await confirmar('Excluir o escaneamento de ' + new Date(atual.data).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) + '? As medidas e as imagens dele serão apagadas.'))) return;
    try { await Hist.excluir(atual.id); atual = null; toast('Escaneamento excluído.'); mostrarHistorico('trocar'); }
    catch (e) { toast('ERRO: não consegui excluir.', true); }
  }

  // ---------- início ----------
  function atualizarInicio() {
    if (cfg.alturaCm) $('#altura').value = cfg.alturaCm;
    document.querySelectorAll('#selCamera button').forEach(b => b.classList.toggle('on', b.dataset.cam === cfg.camera));
  }
  document.querySelectorAll('#selCamera button').forEach(b => b.addEventListener('click', () => {
    cfg.camera = b.dataset.cam; gravarJSON(LS_CFG, cfg); atualizarInicio();
  }));
  $('#btnComecar').addEventListener('click', comecar);
  $('#btnCancelar').addEventListener('click', cancelar);
  $('#btnDiag').addEventListener('click', () => Diag.exportar());
  $('#btnVoz').addEventListener('click', () => {
    Voz.ativa = !Voz.ativa; $('#ondaVoz').style.opacity = Voz.ativa ? 1 : 0.15;
    if (!Voz.ativa) try { speechSynthesis.cancel(); } catch (e) { }
  });
  $('#btnHistorico').addEventListener('click', mostrarHistorico);
  $('#btnVerHistorico').addEventListener('click', mostrarHistorico);
  $('#btnVoltarHist').addEventListener('click', () => history.back());
  $('#btnBackup').addEventListener('click', fazerBackup);
  $('#btnRestaurar').addEventListener('click', () => $('#arqRestaurar').click());
  $('#arqRestaurar').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) restaurar(f); });
  $('#btnExcluir').addEventListener('click', excluirAtual);
  $('#btnExportar').addEventListener('click', exportar);
  $('#btnCopiar').addEventListener('click', copiar);
  $('#btnNovo').addEventListener('click', () => { mostrarTela('telaInicio'); atualizarInicio(); });

  Voz.iniciar();
  atualizarInicio();
  const pronto = migrarAntigo();

  // ---------- atualização: só quando o usuário tocar em "Atualizar agora" ----------
  let versaoNova = null, querAtualizar = false;
  function escaneando() { return $('#telaScanner').classList.contains('ativa'); }
  function avisarVersaoNova(sw) {
    versaoNova = sw;
    $('#atualizacao').style.display = escaneando() ? 'none' : 'flex';
  }
  $('#btnAtualizar').addEventListener('click', () => {
    if (!versaoNova || escaneando()) return;
    querAtualizar = true;
    try { sessionStorage.setItem('anatoscan.atualizado', APP_VERSION); } catch (e) { }
    $('#btnAtualizar').textContent = 'Atualizando…';
    versaoNova.postMessage({ tipo: 'atualizar' });
  });
  try {
    const antes = sessionStorage.getItem('anatoscan.atualizado');
    if (antes) { sessionStorage.removeItem('anatoscan.atualizado'); if (antes !== APP_VERSION) setTimeout(() => toast('App atualizado para a versão ' + APP_VERSION), 400); }
  } catch (e) { }
  if ('serviceWorker' in navigator && !MODO_TESTE && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (querAtualizar) location.reload(); });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      const verificar = () => { if (reg.waiting && navigator.serviceWorker.controller) avisarVersaoNova(reg.waiting); };
      reg.addEventListener('updatefound', () => {
        const n = reg.installing;
        if (n) n.addEventListener('statechange', () => { if (n.state === 'installed') verificar(); });
      });
      verificar();
      reg.update().catch(() => { });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => { }); });
    }).catch(() => { });
  }

  // Reabre onde a pessoa estava (resultado ou histórico), se foi há menos de 12 horas.
  async function restaurarTela() {
    try { history.replaceState({ tela: 'telaInicio' }, ''); } catch (e) { }
    await pronto;
    let v = null; try { v = JSON.parse(localStorage.getItem(LS_TELA)); } catch (e) { }
    if (!v || Date.now() - v.t > 12 * 3600 * 1000) return;
    try {
      if (v.tela === 'telaResultado' && v.id) { const rec = await Hist.ler(v.id); if (rec) { atual = rec; mostrarResultado(); } }
      else if (v.tela === 'telaHistorico') mostrarHistorico();
    } catch (e) { }
  }
  const restaurado = restaurarTela();

  // Ganchos para testes automatizados
  window.AnatoScan = {
    versao: APP_VERSION, processarQuadro, pronto, restaurado,
    estado: () => (S ? S.estado : null),
    instrucao: () => $('#instrucao').textContent,
    ultimaFala: () => Voz.ultimoTexto,
    exportacao: () => dadosExportacao(),
    atual: () => atual,
    rotulos: () => ultimosRotulos.slice(),
    historico: () => Hist.listar()
  };
})();
