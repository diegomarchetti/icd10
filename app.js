/**
 * Applicazione di supporto alla transcodifica sanitaria:
 * - Diagnosi: ICD-9-CM <-> ICD-10-IM
 * - Procedure: ICD-9-CM <-> CIPI
 *
 * Tutti i dati risiedono nei JSON statici in ./data/ (100% client-side, compatibile con GitHub Pages).
 */

// ============================================================================
// CONFIGURAZIONE E STATO GLOBALE
// ============================================================================
const CONFIG = {
  percorsoDiagnosi: "data/diagnosi.json",
  percorsoProcedure: "data/procedure.json",
  risultatiPerPagina: 40,      // Numero massimo di schede renderizzate per volta
  sogliaFiltroInterno: 5,      // Mostra la barra di filtro interno se le opzioni 1:N sono >= 5
  ritardoRicercaMs: 120        // Debounce digitazione per fluidità istantanea
};

const stato = {
  ambito: "diagnosi",          // "diagnosi" | "procedure"
  direzione: "diretta",        // "diretta" (ICD9 -> Nuovo) | "inversa" (Nuovo -> ICD9)
  cacheDati: {
    diagnosi: null,
    procedure: null
  },
  queryCorrente: "",
  cercaAncheTarget: false,
  risultatiTrovati: [],
  limiteVisualizzato: CONFIG.risultatiPerPagina
};

// Riferimenti DOM
const dom = {
  tabDiagnosi: document.getElementById("tab-diagnosi"),
  tabProcedure: document.getElementById("tab-procedure"),
  btnInverti: document.getElementById("btn-inverti"),
  labelSorgente: document.getElementById("label-sorgente"),
  labelDestinazione: document.getElementById("label-destinazione"),
  inputRicerca: document.getElementById("input-ricerca"),
  btnPulisci: document.getElementById("btn-pulisci"),
  chkCercaTarget: document.getElementById("chk-cerca-target"),
  statsInfo: document.getElementById("stats-info"),
  areaRisultati: document.getElementById("area-risultati")
};

// ============================================================================
// FUNZIONI DI UTILITÀ E NORMALIZZAZIONE
// ============================================================================

/** Escapa caratteri speciali HTML per evitare problemi di rendering */
function escapeHtml(testo) {
  if (!testo) return "";
  return String(testo)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** Normalizza il testo per la ricerca full-text (minuscolo, senza accenti) */
function normalizzaTesto(str) {
  if (!str) return "";
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

/** Normalizza un codice sanitario (maiuscolo, senza punti, spazi, † o *) */
function normalizzaCodice(cod) {
  if (!cod) return "";
  return cod
    .toUpperCase()
    .replace(/[\.\s†\*]/g, "")
    .trim();
}

/** Pulisce il codice prima di copiarlo negli appunti (toglie † e * per incollarlo nelle SDO) */
function codicePulitoPerCopia(cod) {
  return cod.replace(/[†\*]/g, "").trim();
}

/** Evidenzia i token cercati all'interno di una descrizione già escapata */
function evidenziaMatch(testoEscapato, tokens) {
  if (!tokens || tokens.length === 0 || !testoEscapato) return testoEscapato;
  let risultato = testoEscapato;
  tokens.forEach((tok) => {
    if (tok.length < 2) return;
    const tokEsc = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(${tokEsc})`, "gi");
    risultato = risultato.replace(regex, "<mark>$1</mark>");
  });
  return risultato;
}

// ============================================================================
// CARICAMENTO E INDICIZZAZIONE DATI JSON
// ============================================================================

/** Prepara campi pre-normalizzati su ciascun record per ricerche istantanee */
function indicizzaDataset(dataset) {
  ["diretta", "inversa"].forEach((dir) => {
    if (!dataset[dir]) return;
    dataset[dir].forEach((item) => {
      item._cNorm = normalizzaCodice(item.c);
      item._dNorm = normalizzaTesto(item.d);
      // Eventuali codici secondari estratti nelle procedure es. ["00.24", "88.55"]
      item._kNorm = Array.isArray(item.k) ? item.k.map(normalizzaCodice) : [];
      // Testo concatenato dei target (usato solo se l'utente spunta "Cerca anche nei target")
      item._tNorm = item.t
        .map((t) => `${normalizzaCodice(t.c)} ${normalizzaTesto(t.d)}`)
        .join(" ");
    });
  });
  return dataset;
}

async function caricaAmbito(ambito) {
  if (stato.cacheDati[ambito]) {
    return stato.cacheDati[ambito];
  }

  mostraCaricamento(ambito);
  const url = ambito === "diagnosi" ? CONFIG.percorsoDiagnosi : CONFIG.percorsoProcedure;

  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Errore HTTP ${response.status} nel caricamento di ${url}`);
    }
    const json = await response.json();
    stato.cacheDati[ambito] = indicizzaDataset(json);
    return stato.cacheDati[ambito];
  } catch (err) {
    mostraErroreCaricamento(url, err);
    return null;
  }
}

// ============================================================================
// MOTORE DI RICERCA E ORDINAMENTO PER RILEVANZA
// ============================================================================

function eseguiRicerca() {
  const dataset = stato.cacheDati[stato.ambito];
  if (!dataset) return;

  const lista = dataset[stato.direzione] || [];
  const rawQuery = stato.queryCorrente.trim();

  aggiornaContatoreArchivio(lista.length);

  if (!rawQuery) {
    mostraSchermataIniziale();
    return;
  }

  const qCodice = normalizzaCodice(rawQuery);
  const qTesto = normalizzaTesto(rawQuery);
  const tokens = qTesto.split(/\s+/).filter(Boolean);

  // Calcola un punteggio di rilevanza per ogni voce
  const abbinati = [];

  for (let i = 0; i < lista.length; i++) {
    const item = lista[i];
    let punteggio = 0;

    // 1. Match esatto sul codice sorgente (es. "401.9" o "4019")
    if (qCodice && item._cNorm === qCodice) {
      punteggio = 100;
    }
    // 2. Prefisso del codice sorgente (es. "401" trova "401.0", "401.1", "401.9")
    else if (qCodice && qCodice.length >= 2 && item._cNorm.startsWith(qCodice)) {
      punteggio = 80;
    }
    // 3. Match su codice secondario combinato nelle procedure (es. "88.55" in "00.24 (88.55)")
    else if (qCodice && item._kNorm.some((k) => k === qCodice || (qCodice.length >= 3 && k.startsWith(qCodice)))) {
      punteggio = 70;
    }
    // 4. Match di tutte le parole nella descrizione sorgente (es. "frattura femore")
    else if (tokens.length > 0 && tokens.every((tok) => item._dNorm.includes(tok))) {
      punteggio = 50;
    }
    // 5. Ricerca opzionale nei codici/descrizioni di destinazione
    else if (
      stato.cercaAncheTarget &&
      tokens.length > 0 &&
      tokens.every((tok) => item._tNorm.includes(tok) || (qCodice.length >= 3 && item._tNorm.includes(qCodice.toLowerCase())))
    ) {
      punteggio = 25;
    }

    if (punteggio > 0) {
      abbinati.push({ item, punteggio });
    }
  }

  // Ordina: prima per punteggio decrescente, poi per codice crescente
  abbinati.sort((a, b) => {
    if (b.punteggio !== a.punteggio) return b.punteggio - a.punteggio;
    return a.item.c.localeCompare(b.item.c, "it");
  });

  stato.risultatiTrovati = abbinati.map((x) => x.item);
  stato.limiteVisualizzato = CONFIG.risultatiPerPagina;
  renderizzaRisultati(tokens);
}

// ============================================================================
// RENDERING INTERFACCIA E SCHEDE
// ============================================================================

function aggiornaEtichetteUI() {
  const isDiag = stato.ambito === "diagnosi";
  const isDir = stato.direzione === "diretta";

  dom.tabDiagnosi.classList.toggle("active", isDiag);
  dom.tabDiagnosi.setAttribute("aria-selected", String(isDiag));
  dom.tabProcedure.classList.toggle("active", !isDiag);
  dom.tabProcedure.setAttribute("aria-selected", String(!isDiag));

  const nomeVecchio = "ICD-9-CM";
  const nomeNuovo = isDiag ? "ICD-10-IM" : "CIPI";

  if (isDir) {
    dom.labelSorgente.textContent = nomeVecchio;
    dom.labelDestinazione.textContent = nomeNuovo;
    dom.inputRicerca.placeholder = isDiag
      ? "Cerca diagnosi per codice ICD-9 (es. 401.9 o 733.19) o parole nella descrizione..."
      : "Cerca procedura per codice ICD-9 (es. 00.01 o 88.55) o parole nella descrizione...";
  } else {
    dom.labelSorgente.textContent = nomeNuovo;
    dom.labelDestinazione.textContent = nomeVecchio;
    dom.inputRicerca.placeholder = isDiag
      ? "Ricerca inversa: inserisci codice ICD-10-IM (es. I10 o A06.4) o descrizione..."
      : "Ricerca inversa: inserisci codice CIPI (es. 39.9A.10) o descrizione...";
  }
}

function aggiornaContatoreArchivio(totale) {
  const tipo = stato.direzione === "diretta" ? "codici ICD-9" : (stato.ambito === "diagnosi" ? "codici ICD-10-IM" : "codici CIPI");
  dom.statsInfo.textContent = `Archivio attivo: ${totale.toLocaleString("it-IT")} ${tipo}`;
}

function mostraCaricamento(ambito) {
  const nome = ambito === "diagnosi" ? "Diagnosi (ICD-10-IM)" : "Procedure (CIPI)";
  dom.areaRisultati.innerHTML = `
    <div class="empty-state-card">
      <h2>Caricamento archivio ${nome}...</h2>
      <p>Preparazione dell'indice di ricerca istantanea in corso.</p>
    </div>
  `;
}

function mostraErroreCaricamento(url, err) {
  dom.areaRisultati.innerHTML = `
    <div class="empty-state-card" style="border-color: #fca5a5;">
      <h2 style="color: #991b1b;">Impossibile caricare il file ${escapeHtml(url)}</h2>
      <p>
        Se hai aperto <code>index.html</code> con doppio clic direttamente dal file system (<code>file:///</code>),
        il browser blocca per sicurezza il caricamento dei file JSON locali.<br/><br/>
        <strong>Per testarlo in locale:</strong> apri il terminale in <code>D:\\ICD10\\web</code> ed esegui
        <code>python -m http.server 8080</code>, poi visita <code>http://localhost:8080</code>.
        Su GitHub Pages funzionerà automaticamente senza alcuna configurazione.
      </p>
      <p style="font-size: 0.8rem; color: #64748b;">Dettaglio tecnico: ${escapeHtml(err.message)}</p>
    </div>
  `;
}

function mostraSchermataIniziale() {
  const isDiag = stato.ambito === "diagnosi";
  const isDir = stato.direzione === "diretta";

  let esempi = [];
  if (isDiag && isDir) {
    esempi = [
      { q: "401.9", label: "401.9 (Corrispondenza 1:1)" },
      { q: "733.19", label: "733.19 (Esplosione 1:53 con filtro)" },
      { q: "006.3", label: "006.3 (Doppia codifica † / *)" },
      { q: "diabete tipo 2", label: "diabete tipo 2 (Ricerca testuale)" }
    ];
  } else if (!isDiag && isDir) {
    esempi = [
      { q: "00.01", label: "00.01 (Corrispondenza 1:1)" },
      { q: "88.55", label: "88.55 (Codice combinato tra parentesi)" },
      { q: "81.54", label: "81.54 (Protesi ginocchio 1:N)" },
      { q: "colecistectomia laparoscopica", label: "colecistectomia laparoscopica" }
    ];
  } else if (isDiag && !isDir) {
    esempi = [
      { q: "I10", label: "I10 (ICD-10 → ICD-9)" },
      { q: "I61.0", label: "I61.0 (Molti a 1 → 431)" },
      { q: "polmonite", label: "polmonite (Ricerca testuale)" }
    ];
  } else {
    esempi = [
      { q: "39.9A.10", label: "39.9A.10 (CIPI → ICD-9)" },
      { q: "00.KE.1B", label: "00.KE.1B (Multi-codice ICD-9)" },
      { q: "artroscopia", label: "artroscopia (Ricerca testuale)" }
    ];
  }

  const chipsHtml = esempi
    .map((e) => `<button type="button" class="example-chip" data-query="${escapeHtml(e.q)}">Prova: <strong>${escapeHtml(e.label)}</strong></button>`)
    .join("");

  dom.areaRisultati.innerHTML = `
    <div class="empty-state-card">
      <h2>Inizia a digitare un codice o una descrizione clinica</h2>
      <p>
        Puoi inserire un codice con o senza punto (es. <code>401.9</code> oppure <code>4019</code>)
        oppure più parole chiave anche non consecutive. Nei casi <strong>1 a molti</strong> potrai filtrare ulteriormente i risultati.
      </p>
      <div class="examples-grid">${chipsHtml}</div>
    </div>
  `;
}

function renderizzaRisultati(tokens) {
  const totale = stato.risultatiTrovati.length;

  if (totale === 0) {
    dom.areaRisultati.innerHTML = `
      <div class="empty-state-card">
        <h2>Nessuna corrispondenza trovata per "${escapeHtml(stato.queryCorrente)}"</h2>
        <p>
          Prova a ridurre il numero di parole chiave, a cercare solo le prime cifre del codice
          oppure spunta l'opzione <em>"Cerca anche nelle descrizioni dei codici di destinazione"</em>.
        </p>
      </div>
    `;
    return;
  }

  const fetta = stato.risultatiTrovati.slice(0, stato.limiteVisualizzato);
  const cardsHtml = fetta.map((item, idx) => creaCardHtml(item, idx, tokens)).join("");

  const mostraAltroHtml =
    totale > stato.limiteVisualizzato
      ? `<div class="load-more-wrapper">
           <button type="button" id="btn-mostra-altri" class="load-more-btn">
             Mostra altri risultati (${stato.limiteVisualizzato} di ${totale.toLocaleString("it-IT")} visualizzati)
           </button>
         </div>`
      : "";

  dom.areaRisultati.innerHTML = `
    <div class="results-summary-bar">
      <span>Trovati <strong>${totale.toLocaleString("it-IT")}</strong> codici corrispondenti</span>
      <span>${stato.direzione === "diretta" ? "Ordine: corrispondenza principale DRG in alto" : "Tabella di transcodifica speciale (DRG)"}</span>
    </div>
    ${cardsHtml}
    ${mostraAltroHtml}
  `;
}

function creaCardHtml(item, cardIndex, tokens) {
  const numTarget = item.t.length;
  const is1to1 = numTarget === 1;
  const hasCombo = item.c.includes("(") || item.c.includes(";");

  const badgeCardinalita = is1to1
    ? `<span class="badge badge-1to1">Corrispondenza 1 a 1</span>`
    : `<span class="badge badge-1toN">1 a molti (${numTarget} opzioni)</span>`;

  const badgeCombo = hasCombo
    ? `<span class="badge badge-combo" title="Codice composito">Associazione multi-codice ICD-9</span>`
    : "";

  const descSrcEvidenziata = evidenziaMatch(escapeHtml(item.d || "Descrizione non disponibile"), tokens);

  // Barra filtro interno se ci sono molte opzioni 1:N
  const innerFilterHtml =
    numTarget >= CONFIG.sogliaFiltroInterno
      ? `<div class="inner-filter-bar">
           <input
             type="text"
             class="inner-filter-input"
             data-card-idx="${cardIndex}"
             placeholder="🔍 Filtra tra queste ${numTarget} opzioni per parola chiave o codice..."
             aria-label="Filtra opzioni per ${escapeHtml(item.c)}"
           />
           <span class="inner-filter-count" id="inner-count-${cardIndex}">${numTarget} di ${numTarget}</span>
         </div>`
      : "";

  const targetsHtml = item.t
    .map((t) => creaTargetRowHtml(t, numTarget, tokens))
    .join("");

  return `
    <article class="result-card" id="card-${cardIndex}">
      <div class="source-header">
        <div class="source-main">
          <span class="code-pill-src">${escapeHtml(item.c)}</span>
          <span class="source-desc">${descSrcEvidenziata}</span>
        </div>
        <div class="source-badges">
          ${badgeCombo}
          ${badgeCardinalita}
        </div>
      </div>
      ${innerFilterHtml}
      <div class="targets-list" id="targets-list-${cardIndex}">
        ${targetsHtml}
      </div>
    </article>
  `;
}

function creaTargetRowHtml(target, numTargetInCard, tokens) {
  const codeRaw = target.c || "";
  const codeClean = codicePulitoPerCopia(codeRaw);
  const hasDaggerOrStar = codeRaw.includes("†") || codeRaw.includes("*");

  const pills = [];

  // Mostra il badge DRG principale soprattutto quando ci sono più opzioni 1:N
  if (target.drg && numTargetInCard > 1) {
    pills.push(`<span class="meta-pill meta-drg" title="Codice di riferimento nella tabella speciale DRG">★ Equivalente DRG</span>`);
  }

  // Segnala se più vecchi codici ICD-9 convergono su questo nuovo codice (Molti a 1)
  if (target.n1 && target.n1 > 1) {
    pills.push(`<span class="meta-pill meta-n1" title="Più codici ICD-9 convergono su questo codice">Molti a 1 (${target.n1} codici ICD-9)</span>`);
  }

  // Avviso sistema Croce / Asterisco
  if (hasDaggerOrStar) {
    pills.push(`<span class="meta-pill meta-dagger">Doppia codifica † eziologia / * manifestazione</span>`);
  }

  // Eventuale nota ministeriale residua (es. Proposta CCIOMS)
  if (target.nota) {
    pills.push(`<span class="meta-pill meta-note">Nota: ${escapeHtml(target.nota)}</span>`);
  }

  const descEvidenziata = stato.cercaAncheTarget
    ? evidenziaMatch(escapeHtml(target.d || ""), tokens)
    : escapeHtml(target.d || "");

  return `
    <div class="target-row ${target.drg && numTargetInCard > 1 ? "is-drg" : ""}" data-search="${escapeHtml(normalizzaCodice(codeRaw) + " " + normalizzaTesto(target.d))}">
      <div class="target-info">
        <span class="code-pill-dst">${escapeHtml(codeRaw)}</span>
        <div class="target-text-block">
          <div class="target-desc">${descEvidenziata}</div>
          ${pills.length ? `<div class="target-meta-pills">${pills.join("")}</div>` : ""}
        </div>
      </div>
      <button type="button" class="copy-btn" data-copy="${escapeHtml(codeClean)}" title="Copia codice ${escapeHtml(codeClean)}">
        Copia ${escapeHtml(codeClean)}
      </button>
    </div>
  `;
}

// ============================================================================
// GESTIONE EVENTI UTENTE
// ============================================================================

let timerDebounce = null;

dom.inputRicerca.addEventListener("input", (e) => {
  stato.queryCorrente = e.target.value;
  dom.btnPulisci.classList.toggle("hidden", !stato.queryCorrente);

  clearTimeout(timerDebounce);
  timerDebounce = setTimeout(eseguiRicerca, CONFIG.ritardoRicercaMs);
});

dom.btnPulisci.addEventListener("click", () => {
  stato.queryCorrente = "";
  dom.inputRicerca.value = "";
  dom.btnPulisci.classList.add("hidden");
  dom.inputRicerca.focus();
  eseguiRicerca();
});

dom.chkCercaTarget.addEventListener("change", (e) => {
  stato.cercaAncheTarget = e.target.checked;
  if (stato.queryCorrente.trim()) {
    eseguiRicerca();
  }
});

// Cambio Tab Diagnosi / Procedure
[dom.tabDiagnosi, dom.tabProcedure].forEach((btn) => {
  btn.addEventListener("click", async () => {
    const nuovoAmbito = btn.dataset.ambito;
    if (nuovoAmbito === stato.ambito) return;

    stato.ambito = nuovoAmbito;
    aggiornaEtichetteUI();
    await caricaAmbito(nuovoAmbito);
    eseguiRicerca();
    dom.inputRicerca.focus();
  });
});

// Inversione Direzione (Diretta <-> Inversa)
dom.btnInverti.addEventListener("click", () => {
  stato.direzione = stato.direzione === "diretta" ? "inversa" : "diretta";
  aggiornaEtichetteUI();
  eseguiRicerca();
  dom.inputRicerca.focus();
});

// Delega eventi nell'area risultati (Copia codice, Esempi cliccabili, Mostra altri)
dom.areaRisultati.addEventListener("click", async (e) => {
  // 1. Pulsante Copia codice
  const copyBtn = e.target.closest(".copy-btn");
  if (copyBtn) {
    const testoDaCopiare = copyBtn.dataset.copy;
    try {
      await navigator.clipboard.writeText(testoDaCopiare);
      const testoOriginale = copyBtn.textContent;
      copyBtn.textContent = "✓ Copiato!";
      copyBtn.classList.add("copied");
      setTimeout(() => {
        copyBtn.textContent = testoOriginale;
        copyBtn.classList.remove("copied");
      }, 1400);
    } catch {
      // Fallback per browser senza permesso clipboard
      prompt("Copia il codice:", testoDaCopiare);
    }
    return;
  }

  // 2. Chip esempio nella schermata iniziale
  const exampleChip = e.target.closest(".example-chip");
  if (exampleChip) {
    const q = exampleChip.dataset.query;
    dom.inputRicerca.value = q;
    stato.queryCorrente = q;
    dom.btnPulisci.classList.remove("hidden");
    eseguiRicerca();
    return;
  }

  // 3. Pulsante "Mostra altri risultati"
  if (e.target.id === "btn-mostra-altri") {
    stato.limiteVisualizzato += CONFIG.risultatiPerPagina;
    const tokens = normalizzaTesto(stato.queryCorrente).split(/\s+/).filter(Boolean);
    renderizzaRisultati(tokens);
  }
});

// Filtro rapido interno alle card 1:N
dom.areaRisultati.addEventListener("input", (e) => {
  if (!e.target.classList.contains("inner-filter-input")) return;

  const cardIdx = e.target.dataset.cardIdx;
  const listaEl = document.getElementById(`targets-list-${cardIdx}`);
  const countEl = document.getElementById(`inner-count-${cardIdx}`);
  if (!listaEl) return;

  const qNorm = normalizzaTesto(e.target.value);
  const qCod = normalizzaCodice(e.target.value).toLowerCase();
  const tokens = qNorm.split(/\s+/).filter(Boolean);

  const righe = listaEl.querySelectorAll(".target-row");
  let visibili = 0;

  righe.forEach((riga) => {
    const haystack = riga.dataset.search || "";
    const match =
      tokens.length === 0 ||
      tokens.every((t) => haystack.includes(t)) ||
      (qCod && haystack.includes(qCod));

    riga.classList.toggle("hidden", !match);
    if (match) visibili++;
  });

  if (countEl) {
    countEl.textContent = `${visibili} di ${righe.length}`;
  }
});

// ============================================================================
// AVVIO APPLICAZIONE
// ============================================================================
(async function init() {
  aggiornaEtichetteUI();
  await caricaAmbito("diagnosi");
  eseguiRicerca();
  dom.inputRicerca.focus();

  // Precarica in background le Procedure dopo 800ms così il cambio tab sarà istantaneo
  setTimeout(() => {
    caricaAmbito("procedure");
  }, 800);
})();