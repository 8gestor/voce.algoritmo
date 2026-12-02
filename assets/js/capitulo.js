/*
 * capitulo.js — comportamento comum a todas as páginas de capítulo.
 *
 * Conversa com o leitor (index.html) via postMessage:
 *   recebe  { type: 'theme',      value: 'paper' | 'dark' | 'light' | 'sepia' }
 *   recebe  { type: 'font',       value: <px> }
 *   recebe  { type: 'typeface',   value: 'serif' | 'legible' | 'mono' }
 *   recebe  { type: 'margins',    value: 'narrow' | 'medium' | 'wide' }
 *   recebe  { type: 'align',      value: 'left' | 'justify' }
 *   recebe  { type: 'readlang',   value: 'pt' | 'en' }       idioma em que o texto é exibido
 *   recebe  { type: 'audiolang',  value: 'pt' | 'en' }       idioma em que o texto é narrado
 *   recebe  { type: 'voice',      value: { lang, name } }    voz escolhida para um idioma
 *   recebe  { type: 'rate',       value: <velocidade da narração> }
 *   recebe  { type: 'tts-toggle' }
 *   envia   { type: 'tts-state',  isPlaying: <bool> }
 *
 * TRADUÇÃO. Cada unidade traduzível tem data-id (ex.: "c01-003"). O texto original (PT) é
 * guardado ao carregar; a tradução (EN) vem de assets/i18n/en/<página>.js, que registra
 * window.DD_I18N['<página>'] = { id: 'html traduzido' }. Unidade sem tradução cai para PT.
 *
 * NARRAÇÃO. Lê, em ordem, cada elemento .speakable, sentença por sentença. O idioma do áudio
 * é independente do idioma da leitura: se forem diferentes, a palavra destacada na tela
 * acompanha a posição relativa da fala (ancorada por sentenças quando os dois textos têm o
 * mesmo número delas). Mudar a velocidade NÃO muda de parágrafo: retoma da palavra atual.
 */
(function () {
    'use strict';

    const synth = window.speechSynthesis;
    const root = document.documentElement;
    const LANG_TAG = { pt: 'pt-BR', en: 'en-US' };

    /* Sincronia da narração. Muitas vozes (sobretudo as de rede) NÃO enviam o evento "boundary"
       de cada palavra; mesmo as que enviam podem falhar. Por isso o destaque segue uma LINHA DO
       TEMPO PREVISTA da fala (caracteres por segundo + pausas de pontuação), corrigida de três
       maneiras: (1) cada evento de palavra recebido reajusta a escala do tempo; (2) a velocidade
       real de cada voz é aprendida ao fim de cada trecho e guardada; (3) sentenças longas são
       cortadas em trechos menores, de modo que o erro nunca se acumula por muito tempo. */
    const DEFAULT_CPS = { pt: 15.5, en: 16 };                       // caracteres falados por segundo, a velocidade 1, sem pausas
    const PAUSE = { comma: 0.16, clause: 0.26, sentence: 0.40 };    // segundos, a velocidade 1
    const SPLIT_OVER = 150;     // só sentenças com mais caracteres que isto são divididas
    const SPLIT_MIN = 60;       // tamanho mínimo de um trecho
    const SPLIT_TAIL = 30;      // sobra mínima depois do corte
    const ABBR = /^(Dr|Dra|Sr|Sra|Prof|etc|vs|St|Mr|Mrs|Ms|U\.S|e\.g|i\.e)\.$/i;

    /* ------------------------------------------------------------ preferências */
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('dd-settings') || '{}'); } catch (err) { saved = {}; }

    const state = {
        readLang: saved.readLang === 'en' ? 'en' : 'pt',
        audioLang: saved.audioLang === 'en' ? 'en' : 'pt',
        rate: Number(saved.rate) || 1,
        voices: Object.assign({ pt: '', en: '' }, saved.voices || {})
    };

    document.body.className = (saved.theme || 'paper') + '-mode';
    if (saved.font) root.style.setProperty('--base-size', saved.font + 'px');
    root.dataset.face = saved.face || 'serif';
    root.dataset.margin = saved.margin || 'medium';
    root.dataset.align = saved.align || 'left';

    /* ------------------------------------------------------------ CSS e traduções */
    const pageKey = window.DD_PAGE || (location.pathname.split('/').pop() || 'index.html').replace(/\.html$/i, '');

    (function loadAssets() {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = 'assets/css/narracao.css';
        document.head.appendChild(link);
    })();

    /* A tradução EN só é baixada quando alguém lê ou ouve em inglês (quem lê em PT não paga esse peso). */
    let enStage = 0;                   // 0 = não pedida, 1 = baixando, 2 = pronta (ou capítulo sem tradução)
    const enWaiters = [];
    function needEn(cb) {
        if (enStage === 2) { if (cb) cb(); return; }
        if (cb) enWaiters.push(cb);
        if (enStage === 1) return;
        enStage = 1;
        const done = () => { enStage = 2; enWaiters.splice(0).forEach((f) => f()); };
        const script = document.createElement('script');
        script.src = 'assets/i18n/en/' + pageKey + '.js';
        script.onload = done;
        script.onerror = done;         // capítulo ainda sem tradução: fica em PT
        document.head.appendChild(script);
    }
    if (state.readLang === 'en' || state.audioLang === 'en') needEn(() => { applyReadLanguage(); });

    // Rolagem suave só quando ajuda: não em velocidade alta nem se o aparelho pede menos movimento.
    const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
    function scrollMode() { return (reduceMotion.matches || state.rate >= 1.6) ? 'instant' : 'smooth'; }   // 'instant', não 'auto': o CSS dos capítulos já define smooth

    const units = new Map();     // id -> { el, pt }
    document.querySelectorAll('[data-id]').forEach((el) => {
        if (el.parentElement && el.parentElement.closest('[data-id]')) return;   // rótulo dentro de outra unidade
        units.set(el.dataset.id, { el: el, pt: el.innerHTML });
    });
    const queue = Array.from(document.querySelectorAll('.speakable[data-id]'));

    function enTable() { return (window.DD_I18N && window.DD_I18N[pageKey]) || {}; }
    function hasEn(id) { return typeof enTable()[id] === 'string' && enTable()[id] !== ''; }
    function htmlFor(id, lang) { return lang === 'en' && hasEn(id) ? enTable()[id] : units.get(id).pt; }
    function langFor(id, lang) { return lang === 'en' && hasEn(id) ? 'en' : 'pt'; }

    function applyReadLanguage() {
        ping('lang');                                    // estatísticas: mudar de idioma não conta como leitura
        root.lang = state.readLang === 'en' ? 'en' : 'pt-BR';
        units.forEach((u, id) => {
            u.nw = null;                                 // contagem de palavras muda com o idioma
            if (u.wrapped) return;                       // unidade em narração é refeita por refresh()
            const html = htmlFor(id, state.readLang);
            if (u.shown !== html) { u.el.innerHTML = html; u.shown = html; }
            u.el.lang = langFor(id, state.readLang) === 'en' ? 'en' : 'pt-BR';
        });
        refresh();
    }

    /* ------------------------------------------------------------ texto falado e palavras */
    function plainText(html) {
        const t = html
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/<\/(p|div|li|h[1-6]|td|th|tr|table|ul|ol|section|article|blockquote)>/gi, '$& ');
        const box = document.createElement('div');
        box.innerHTML = t;
        return (box.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function tokenize(text) {
        const out = [];
        const re = /\S+/g;
        let m;
        while ((m = re.exec(text))) out.push({ s: m.index, e: m.index + m[0].length, w: m[0] });
        return out;
    }

    // Índices das palavras que terminam uma sentença.
    function sentenceEnds(tokens) {
        const ends = [];
        tokens.forEach((t, i) => {
            if (/[.!?…]["'”’)\]]*$/.test(t.w) && !ABBR.test(t.w)) ends.push(i);
        });
        if (!ends.length || ends[ends.length - 1] !== tokens.length - 1) ends.push(tokens.length - 1);
        return ends;
    }

    // Pausa que a voz costuma fazer depois da palavra (segundos, a velocidade 1).
    function tokenPause(w) {
        if (/[.!?…]["'”’)\]]*$/.test(w) && !ABBR.test(w)) return PAUSE.sentence;
        if (/[;:]["'”’)\]]*$/.test(w) || /^[—–]$/.test(w)) return PAUSE.clause;
        if (/,["'”’)\]]*$/.test(w)) return PAUSE.comma;
        return 0;
    }

    // Divide uma sentença longa (palavras a..b) em trechos, cortando só em vírgula, ponto e vírgula,
    // dois-pontos ou travessão, e sem deixar trecho minúsculo.
    function splitLong(tokens, a, b) {
        const out = [];
        let start = a;
        for (let i = a; i < b; i++) {
            const w = tokens[i].w;
            if (!(/[,;:]["'”’)\]]*$/.test(w) || /^[—–]$/.test(w))) continue;
            if (tokens[i].e - tokens[start].s >= SPLIT_MIN && tokens[b].e - tokens[i + 1].s >= SPLIT_TAIL) {
                out.push({ a: start, b: i });
                start = i + 1;
            }
        }
        out.push({ a: start, b: b });
        return out;
    }

    /* velocidade real de cada voz, aprendida ao longo do uso */
    let calib = {};
    try { calib = JSON.parse(localStorage.getItem('dd-cps') || '{}') || {}; } catch (err) { calib = {}; }
    function calibKey(lang, voice) { return lang + '|' + (voice ? voice.name : ''); }
    function cpsFor(lang, voice) {
        const c = calib[calibKey(lang, voice)];
        return c > 5 && c < 40 ? c : DEFAULT_CPS[lang];
    }
    function learnCps(lang, voice, measured) {
        const key = calibKey(lang, voice);
        const known = calib[key] > 5 && calib[key] < 40;
        const prev = known ? calib[key] : DEFAULT_CPS[lang];
        if (!(measured > prev * 0.4 && measured < prev * 2.5)) return;       // descarta medida absurda
        const w = known ? 0.4 : 0.75;                                        // a 1ª medida pesa mais
        calib[key] = Math.round((prev * (1 - w) + measured * w) * 100) / 100;
        try { localStorage.setItem('dd-cps', JSON.stringify(calib)); } catch (err) { /* sem armazenamento */ }
    }

    /* ------------------------------------------------------------ plano de uma unidade */
    let plan = null;     // { id, el, speechLang, text, tokens, chunks, words, map }

    function wrapWords(el) {
        const spans = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.nodeValue.trim() && !/^(SCRIPT|STYLE)$/.test(n.parentElement.tagName))
                ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
        });
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        nodes.forEach((node) => {
            const frag = document.createDocumentFragment();
            node.nodeValue.split(/(\s+)/).forEach((piece) => {
                if (!piece) return;
                if (/^\s+$/.test(piece)) { frag.appendChild(document.createTextNode(piece)); return; }
                const sp = document.createElement('span');
                sp.className = 'w';
                sp.textContent = piece;
                frag.appendChild(sp);
                spans.push(sp);
            });
            node.parentNode.replaceChild(frag, node);
        });
        return spans;
    }

    function buildPlan(el) {
        const id = el.dataset.id;
        const u = units.get(id);
        const readHtml = htmlFor(id, state.readLang);
        const speechLang = langFor(id, state.audioLang);
        const speechHtml = htmlFor(id, state.audioLang);

        u.el.innerHTML = readHtml;                       // recomeça do HTML limpo antes de envolver
        u.shown = readHtml;
        const words = wrapWords(u.el);
        u.wrapped = true;

        const text = plainText(speechHtml);
        const tokens = tokenize(text);
        const ends = sentenceEnds(tokens);
        const chunks = [];
        let from = 0;
        ends.forEach((last) => {
            if (last < from) return;
            const long = tokens[last].e - tokens[from].s > SPLIT_OVER;
            (long ? splitLong(tokens, from, last) : [{ a: from, b: last }]).forEach((c) => chunks.push(c));
            from = last + 1;
        });

        // mapa: palavra falada -> palavra exibida
        const N = tokens.length, M = words.length;
        let map;
        if (N === M || N === 0 || M === 0) {
            map = (k) => Math.min(k, Math.max(M - 1, 0));
        } else {
            const dispTokens = words.map((sp) => ({ w: sp.textContent }));
            const dEnds = sentenceEnds(dispTokens);
            if (dEnds.length === ends.length) {
                map = (k) => {
                    let si = 0;
                    while (si < ends.length - 1 && k > ends[si]) si++;
                    const sa = si === 0 ? 0 : ends[si - 1] + 1, sb = ends[si];
                    const da = si === 0 ? 0 : dEnds[si - 1] + 1, db = dEnds[si];
                    const f = (k - sa + 0.5) / (sb - sa + 1);
                    return Math.min(db, da + Math.floor(f * (db - da + 1)));
                };
            } else {
                map = (k) => Math.min(M - 1, Math.floor((k + 0.5) / N * M));
            }
        }
        return { id: id, el: u.el, speechLang: speechLang, text: text, tokens: tokens, chunks: chunks, words: words, map: map, cur: -1 };
    }

    function unwrapUnit(id) {
        const u = units.get(id);
        if (!u) return;
        u.wrapped = false;
        const html = htmlFor(id, state.readLang);
        u.el.innerHTML = html;
        u.shown = html;
    }

    /* ------------------------------------------------------------ vozes */
    function pickVoice(lang) {
        const voices = synth.getVoices();
        const tag = LANG_TAG[lang];
        const mine = voices.filter((v) => v.lang.replace('_', '-').toLowerCase().indexOf(lang) === 0);
        if (state.voices[lang]) {
            const chosen = voices.find((v) => v.name === state.voices[lang]);
            if (chosen) return chosen;
        }
        // Mesma preferência do resto do site: neural ("Natural", Edge) > online/Google > locais; o idioma exato desempata.
        const rank = (v) =>
            (/natural|neural/i.test(v.name) ? 10 : 0) +
            (/online/i.test(v.name) ? 2 : 0) +
            (v.lang.replace('_', '-').toLowerCase() === tag.toLowerCase() ? 4 : 0) +
            (/google/i.test(v.name) ? 1 : 0) +
            (v.localService ? 0.5 : 0);
        return mine.sort((a, b) => rank(b) - rank(a))[0] || null;
    }

    /* ------------------------------------------------------------ narração */
    let playing = false;
    let qi = 0;                // unidade atual na fila
    let serial = 0;            // invalida utterances antigas (cancel/troca de velocidade/idioma)
    let tok = 0;               // palavra falada atual
    let timer = null;

    function stopTimer() { if (timer) { clearInterval(timer); timer = null; } }

    // Palavra falada agora (cor forte).
    function mark(k) {
        if (!plan) return;
        tok = k;
        const idx = plan.map(k);
        if (idx === plan.cur) return;
        const cur = plan.words[idx];
        let off = false;
        if (cur) {                                       // mede ANTES de mudar classes: evita forçar layout a cada palavra
            const r = cur.getBoundingClientRect();
            off = r.top < 70 || r.bottom > window.innerHeight - 70;
        }
        if (plan.words[plan.cur]) plan.words[plan.cur].classList.remove('now');
        plan.cur = idx;
        if (cur) {
            cur.classList.add('now');
            if (off) cur.scrollIntoView({ block: 'center', behavior: scrollMode() });
        }
    }

    // Trecho falado agora (cor suave): mesmo que a palavra atrase, o trecho certo continua marcado.
    function markSeg(ci) {
        if (!plan) return;
        const c = plan.chunks[ci];
        if (!c) return;
        const a = plan.map(c.a), b = plan.map(c.b);
        plan.words.forEach((sp, i) => sp.classList.toggle('seg', i >= a && i <= b));
    }

    function startUnit(index, fromFraction) {
        if (plan) { unwrapUnit(plan.id); plan = null; }
        qi = index;
        document.querySelectorAll('.speaking').forEach((x) => x.classList.remove('speaking'));
        const el = queue[qi];
        el.classList.add('speaking');
        plan = buildPlan(el);
        el.scrollIntoView({ behavior: scrollMode(), block: 'center' });
        const first = plan.tokens.length ? Math.min(plan.tokens.length - 1, Math.floor((fromFraction || 0) * plan.tokens.length)) : 0;
        speakFrom(first);
    }

    function chunkOf(k) {
        for (let i = 0; i < plan.chunks.length; i++) if (k >= plan.chunks[i].a && k <= plan.chunks[i].b) return i;
        return plan.chunks.length - 1;
    }

    /* Trecho seguinte já entregue ao motor de voz enquanto o atual toca: o motor emenda os dois sem lacuna
       (e com a entonação contínua). Só vale com a mesma `serial`; qualquer cancelamento o descarta. */
    let pre = null;            // { ci, run }
    let curRun = null;         // trecho que a vigia acompanha
    let lastRetry = '';        // evita repetir sem fim o mesmo trecho que não começa

    function speakFrom(k) {
        if (!playing || !plan) return;
        if (!plan.tokens.length) { nextUnit(); return; }
        const my = ++serial;
        pre = null;
        const run = makeRun(chunkOf(k), k, my, false);
        curRun = run;
        mark(run.startTok);
        markSeg(run.ci);
        synth.speak(run.ut);
    }

    function makeRun(ci, k, my, queued) {
        const chunk = plan.chunks[ci];
        const startTok = Math.max(k, chunk.a);
        const base = plan.tokens[startTok].s;
        const endChar = plan.tokens[chunk.b].e;
        const piece = plan.text.slice(base, endChar);
        const pl = plan;                                   // este trecho pertence a ESTA unidade

        const ut = new SpeechSynthesisUtterance(piece);
        ut.lang = LANG_TAG[pl.speechLang];
        ut.rate = state.rate;
        const v = pickVoice(pl.speechLang);
        if (v) { ut.voice = v; ut.lang = v.lang; }

        const tokenAt = (abs) => {
            let lo = 0, hi = pl.tokens.length - 1;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (pl.tokens[mid].s <= abs) lo = mid; else hi = mid - 1;
            }
            return lo;
        };

        // Linha do tempo prevista deste trecho: cum[j] = instante (s) em que a palavra startTok+j
        // começa, contando caracteres, velocidade da voz e pausas de pontuação.
        const rate = state.rate;
        const n = chunk.b - startTok + 1;
        const cum = new Array(n + 1);
        let pauses = 0;
        // Refeita quando a voz de fato começa: um trecho emendado é criado antes de o anterior terminar
        // e só aí a velocidade aprendida (learnCps) já está atualizada.
        const timeline = () => {
            const cps1 = cpsFor(pl.speechLang, v);
            cum[0] = 0; pauses = 0;
            for (let j = 0; j < n; j++) {
                const w = pl.tokens[startTok + j].w;
                const p = j < n - 1 ? tokenPause(w) : 0;
                pauses += p;
                cum[j + 1] = cum[j] + (w.length + 1) / (cps1 * rate) + p / rate;
            }
        };
        timeline();
        let scale = 1;           // ajuste do tempo previsto, corrigido a cada evento de palavra
        let t0 = 0;              // instante em que a voz começou
        let curJ = 0;            // palavra atual dentro do trecho (só avança)
        let lastB = -1;          // última palavra confirmada por evento da voz
        let gapAvg = 1;          // distância média, em palavras, entre eventos
        let dtAvg = 0;           // intervalo médio, em ms, entre eventos
        let lastEv = 0;          // instante do último evento
        let gotB = false;
        let myTimer = null;

        const run = { ci: ci, my: my, ut: ut, startTok: startTok, t: performance.now(), started: false, t0: 0, lastEv: 0, expect: () => cum[n] * scale };

        const advance = (j) => { if (j > curJ) { curJ = j; mark(startTok + j); } };

        ut.onstart = () => {
            if (my !== serial) return;
            t0 = performance.now();
            if (queued) timeline();
            run.started = true; run.t0 = t0; run.lastEv = t0;
            curRun = run;
            if (queued) { mark(startTok); markSeg(ci); }          // o trecho emendado só ganha a cor quando a voz chega nele
            stopTimer();
            myTimer = timer = setInterval(() => {
                if (my !== serial) { stopTimer(); return; }
                const now = performance.now();
                const el = (now - t0) / 1000;
                let j = curJ;
                while (j + 1 < n && cum[j + 1] * scale <= el) j++;
                if (gotB) {
                    // A voz envia eventos: a estimativa só preenche o que o evento atrasou, nunca corre à frente.
                    // Com evento por palavra (gapAvg ~ 1) ela só age se o evento estiver atrasado.
                    const stale = now - lastEv > Math.max(350, dtAvg * 1.6);
                    const room = stale ? Math.max(1, Math.round(gapAvg * 1.2)) : Math.max(0, Math.round(gapAvg) - 1);
                    j = Math.min(j, lastB + room);
                }
                advance(j);
            }, 50);
            // Entrega o próximo trecho da mesma unidade ao motor agora, para a voz emendar sem lacuna.
            if (!pre && ci + 1 < pl.chunks.length && !synth.pending && plan === pl) {
                const nxt = makeRun(ci + 1, pl.chunks[ci + 1].a, my, true);
                pre = { ci: ci + 1, run: nxt };
                synth.speak(nxt.ut);
            }
        };
        ut.onboundary = (e) => {
            if (my !== serial) return;
            if (e.name && e.name !== 'word') return;
            const now = performance.now();
            if (!t0) t0 = now;
            const j = Math.max(0, Math.min(n - 1, tokenAt(base + e.charIndex) - startTok));
            const el = (now - t0) / 1000;
            if (cum[j] > 0.4) scale = Math.min(2.2, Math.max(0.5, scale * 0.4 + (el / cum[j]) * 0.6));
            if (gotB && j > lastB) {
                gapAvg = gapAvg * 0.7 + (j - lastB) * 0.3;
                dtAvg = dtAvg ? dtAvg * 0.7 + (now - lastEv) * 0.3 : (now - lastEv);
            }
            gotB = true;
            lastEv = now; run.lastEv = now;
            if (j > lastB) lastB = j;
            advance(j);
        };
        ut.onend = () => {
            if (my !== serial) return;
            if (timer === myTimer) stopTimer();
            if (t0 && n >= 4) {                                  // aprende a velocidade real desta voz
                const speech = (performance.now() - t0) / 1000 - pauses / rate;
                if (speech > 0.5) learnCps(pl.speechLang, v, piece.length / (speech * rate));
            }
            if (t0) postParent({ type: 'dd-listen', page: pageKey, lang: pl.speechLang, words: n });   // estatísticas: palavras ouvidas
            if (ci + 1 < pl.chunks.length) {
                if (pre && pre.run.my === my && pre.ci === ci + 1) {   // já está na fila do motor: só passa a vigiá-lo
                    curRun = pre.run; curRun.t = performance.now();
                    pre = null;
                } else speakFrom(pl.chunks[ci + 1].a);
            } else nextUnit();
        };
        ut.onerror = (e) => {
            if (my !== serial) return;
            if (timer === myTimer) stopTimer();
            if (e && (e.error === 'canceled' || e.error === 'interrupted')) return;
            pre = null; synth.cancel();
            if (ci + 1 < pl.chunks.length) speakFrom(pl.chunks[ci + 1].a); else nextUnit();
        };
        return run;
    }

    // Vigia contra travamento (motor que engole o speak(), voz de rede que morre no meio, motor pausado sozinho).
    setInterval(() => {
        const r = curRun;
        if (!playing || !plan || !r || r.my !== serial || !synth) return;
        if (synth.paused) synth.resume();
        const now = performance.now();
        const after = (c) => (plan.chunks[c].b + 1 < plan.tokens.length ? plan.chunks[c].b + 1 : plan.tokens.length);
        const resumeAt = (tokenIdx) => {
            const s = ++serial;
            stopTimer(); pre = null; synth.cancel();
            setTimeout(() => {
                if (!playing || !plan || s !== serial) return;
                if (tokenIdx < plan.tokens.length) speakFrom(tokenIdx); else nextUnit();
            }, 60);
        };
        if (!r.started) {
            if (now - r.t < 5000) return;
            const key = plan.id + ':' + r.ci;
            if (lastRetry !== key) { lastRetry = key; resumeAt(r.startTok); }      // 1ª vez: tenta o mesmo trecho de novo
            else resumeAt(after(r.ci));                                            // 2ª: pula este trecho
        } else if (now - r.t0 > (r.expect() * 2.2 + 6) * 1000 && now - r.lastEv > 6000) {
            resumeAt(after(r.ci));                                                 // começou e emudeceu: segue adiante
        }
    }, 500);

    function nextUnit() {
        if (!playing) return;
        if (plan) { unwrapUnit(plan.id); plan = null; }
        if (qi + 1 >= queue.length) {
            qi = 0; halt(); resume = null;
            postParent({ type: 'dd-chapter-end', page: pageKey });     // o leitor pode seguir para o próximo capítulo
            return;
        }
        startUnit(qi + 1, 0);
    }

    // Setas ← →: com a narração tocando, pula para a frase (trecho) anterior/seguinte; no fim ou no início da unidade, vai à vizinha
    function step(dir) {
        if (!playing || !plan) return;
        const ci = chunkOf(Math.max(0, tok)), ti = ci + dir, my = ++serial;
        stopTimer(); synth.cancel();
        setTimeout(() => {
            if (!playing || my !== serial) return;
            if (ti >= plan.chunks.length) { nextUnit(); return; }
            if (ti < 0) { if (qi > 0) { unwrapUnit(plan.id); plan = null; startUnit(qi - 1, 0); } else speakFrom(0); return; }
            speakFrom(plan.chunks[ti].a);
        }, 30);
    }
    window.addEventListener('keydown', (e) => {
        if (e.key === 'F11') { e.preventDefault(); postParent({ type: 'dd-fullscreen' }); return; }
        if (e.altKey || e.ctrlKey || e.metaKey || /^(input|textarea|select)$/i.test((e.target && e.target.tagName) || '')) return;
        if (playing && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { e.preventDefault(); step(e.key === 'ArrowRight' ? 1 : -1); }
    });
    let resume = null;         // onde a narração parou: { id, frac } (o ▶ seguinte continua daí, se ainda estiver à vista)

    function halt() {
        playing = false;
        serial++;
        stopTimer();
        synth.cancel();
        if (plan) {
            resume = { id: plan.id, frac: plan.tokens.length ? Math.max(0, tok) / plan.tokens.length : 0 };
            unwrapUnit(plan.id); plan = null;
        }
        document.querySelectorAll('.speaking').forEach((x) => x.classList.remove('speaking'));
        report(false);
    }

    function toggle() {
        if (playing) { halt(); return; }
        if (!queue.length) return;                       // página sem texto narrável (ex.: estatísticas)
        playing = true;
        report(true);
        // Começa onde a pessoa está: continua da palavra em que parou (se ainda à vista) ou do 1º parágrafo visível.
        const vh = window.innerHeight;
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 80 && r.top < vh - 40; };
        let from = 0, frac = 0;
        const ri = resume ? queue.findIndex((q) => q.dataset.id === resume.id) : -1;
        if (ri >= 0 && visible(queue[ri])) { from = ri; frac = resume.frac; }
        else if (window.scrollY > 40) {
            const vi = queue.findIndex(visible);
            from = vi >= 0 ? vi : (qi < queue.length ? qi : 0);
        }
        resume = null;
        startUnit(from, frac);
    }

    // Recomeça a unidade atual (mudou idioma, voz ou velocidade) sem sair do lugar.
    function refresh(opts) {
        if (!playing || !plan) return;
        const o = opts || {};
        const frac = plan.tokens.length ? tok / plan.tokens.length : 0;
        const keepToken = !o.audioChanged;
        const prevTokens = plan.tokens.length;
        serial++;
        stopTimer();
        synth.cancel();
        const id = plan.id;
        unwrapUnit(id);
        plan = null;
        setTimeout(() => {
            if (!playing) return;
            const index = queue.findIndex((q) => q.dataset.id === id);
            if (index < 0) return;
            qi = index;
            plan = buildPlan(queue[qi]);
            document.querySelectorAll('.speaking').forEach((x) => x.classList.remove('speaking'));
            queue[qi].classList.add('speaking');
            let first = 0;
            if (plan.tokens.length) {
                first = (keepToken && plan.tokens.length === prevTokens)
                    ? Math.min(tok, plan.tokens.length - 1)
                    : Math.min(plan.tokens.length - 1, Math.floor(frac * plan.tokens.length));
            }
            speakFrom(first);
        }, 60);
    }

    function report(isPlaying) {
        window.parent.postMessage({ type: 'tts-state', isPlaying: isPlaying }, '*');
    }

    /* ------------------------------------------------------------ mensagens do leitor */
    window.addEventListener('message', (e) => {
        const d = e.data || {};
        if (d.type === 'theme') document.body.className = d.value + '-mode';
        if (d.type === 'font') root.style.setProperty('--base-size', d.value + 'px');
        if (d.type === 'typeface') root.dataset.face = d.value;
        if (d.type === 'margins') root.dataset.margin = d.value;
        if (d.type === 'align') root.dataset.align = d.value;
        if (d.type === 'restore-pos') restorePos();
        if (d.type === 'readlang' && d.value !== state.readLang) {
            state.readLang = d.value === 'en' ? 'en' : 'pt';
            if (state.readLang === 'en') needEn(() => applyReadLanguage()); else applyReadLanguage();
        }
        if (d.type === 'audiolang' && d.value !== state.audioLang) {
            state.audioLang = d.value === 'en' ? 'en' : 'pt';
            if (state.audioLang === 'en') needEn(() => refresh({ audioChanged: true })); else refresh({ audioChanged: true });
        }
        if (d.type === 'voice' && d.value && LANG_TAG[d.value.lang]) {
            state.voices[d.value.lang] = d.value.name || '';
            if (plan && plan.speechLang === d.value.lang) refresh();
        }
        if (d.type === 'rate') {
            const v = Number(d.value);
            if (v > 0 && v !== state.rate) { state.rate = v; refresh(); }
        }
        if (d.type === 'tts-toggle') toggle();
        if ((d.type === 'step' || d.type === 'step-sentence') && (d.value === 1 || d.value === -1)) step(d.value);
    });

    /* ------------------------------------------------------------ progresso (alimenta as estatísticas do leitor) */
    function postParent(msg) { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*'); }

    // Fração das PALAVRAS que já passaram pela borda de baixo da janela (cada unidade pesa pelo seu tamanho).
    function readFraction() {
        let total = 0, seen = 0;
        const vh = window.innerHeight;
        units.forEach((u) => {
            if (u.nw == null) u.nw = (u.el.textContent.match(/\S+/g) || []).length;   // contado uma vez por idioma
            const w = u.nw;
            if (!w) return;
            total += w;
            const r = u.el.getBoundingClientRect();
            if (r.height <= 0) return;
            seen += w * Math.max(0, Math.min(1, (vh - r.top) / r.height));
        });
        return total ? seen / total : 0;
    }

    /* Posição de leitura: guarda o id do 1º parágrafo à vista (estável entre telas e idiomas) para o leitor retomar. */
    const POS_KEY = 'dd-pos';
    const bornAt = performance.now();
    function savePos() {
        if (performance.now() - bornAt < 2500) return;          // dá tempo de o leitor pedir a retomada antes de sobrescrever
        try {
            const pos = JSON.parse(localStorage.getItem(POS_KEY) || '{}') || {};
            if (window.scrollY < 60) delete pos[pageKey];
            else {
                let id = null;
                for (const [uid, u] of units) { if (u.el.getBoundingClientRect().bottom > 60) { id = uid; break; } }
                if (!id) return;
                pos[pageKey] = id;
            }
            localStorage.setItem(POS_KEY, JSON.stringify(pos));
        } catch (err) { /* sem armazenamento */ }
    }
    function restorePos() {
        try {
            const id = (JSON.parse(localStorage.getItem(POS_KEY) || '{}') || {})[pageKey];
            const u = id && units.get(id);
            if (u) u.el.scrollIntoView({ block: 'start', behavior: 'instant' });   // 'instant' ignora o scroll-behavior suave do CSS
        } catch (err) { /* sem armazenamento */ }
    }

    let pingTimer = null, pingKind = 'scroll';
    function ping(kind) {                               // kind: 'load' | 'scroll' | 'lang'
        if (kind === 'lang' || kind === 'load' || !pingTimer) pingKind = kind;
        if (pingTimer) return;
        pingTimer = setTimeout(() => {
            pingTimer = null;
            postParent({ type: 'dd-progress', page: pageKey, frac: readFraction(), kind: pingKind });
            if (pingKind === 'scroll') savePos();
        }, 250);
    }
    window.addEventListener('scroll', () => ping('scroll'), { passive: true });
    // Rede de segurança: confere a posição também por tempo (cobre rolagens sem evento, como a da narração).
    let lastY = window.scrollY;
    setInterval(() => { if (window.scrollY !== lastY) { lastY = window.scrollY; ping('scroll'); } }, 400);
    window.addEventListener('resize', () => ping('scroll'));
    window.addEventListener('load', () => setTimeout(() => ping('load'), 600));

    /* ------------------------------------------------------------ clique */
    // Clicar em um parágrafo começa a narração a partir dele.
    document.body.addEventListener('click', (e) => {
        if (e.target.closest('a, button, input, select, textarea, summary, label')) return;
        const target = e.target.closest('.speakable');
        if (!target) return;
        const i = queue.indexOf(target);
        if (i === -1) return;
        const my = ++serial;
        stopTimer();
        synth.cancel();
        if (plan) { unwrapUnit(plan.id); plan = null; }
        playing = true;
        report(true);
        // alguns motores engolem um speak() feito no mesmo instante do cancel(): dá um respiro curto
        setTimeout(() => { if (playing && my === serial) startUnit(i, 0); }, 40);
    });

    window.addEventListener('beforeunload', () => synth.cancel());
    if (synth && 'onvoiceschanged' in synth) synth.onvoiceschanged = () => { /* vozes disponíveis */ };

    // Gancho de teste (não usado pelo leitor).
    window.__dd = { state: state, units: units, queue: queue, get plan() { return plan; }, get playing() { return playing; } };
})();
