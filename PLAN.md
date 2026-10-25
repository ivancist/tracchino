# Tracchino — Piano di progetto

Webapp personale (un solo utente) per registrare la spesa, i valori nutrizionali dei prodotti e un diario alimentare, e per analizzare quanto costa mangiare in un certo modo.

Ultimo aggiornamento: 2026-10-12

---

## 1. Decisioni prese

| Tema | Decisione |
|---|---|
| Hosting | Cloudflare Workers con Static Assets: un unico Worker serve la SPA e `/api/*` |
| Frontend | React + TypeScript + Vite, PWA installabile (senza modalità offline) |
| API | Hono sul Worker, validazione con Zod |
| Database | Cloudflare D1 (SQLite) + Drizzle ORM, migrazioni versionate |
| Autenticazione | Cloudflare Access (Zero Trust Free) con login Google, ammessa solo la mia email (configurata come secret, non nel repo pubblico) |
| Connessione | Sempre online, nessuna sincronizzazione offline |
| Storico Google Sheet | Non si importa, si parte da zero |
| Inserimento spesa | Per scontrino: negozio + data, poi le righe |
| Nutrizione | Barcode → Open Food Facts, oppure inserimento manuale (per 100 g / 100 ml) |
| Diario | In grammi oppure con porzioni salvate per prodotto |
| Scansione scontrino | Modello AI vision (Gemini come principale, Workers AI come riserva) + dizionario di alias per catena |
| Costi | 0 € (vedi §7) |

---

## 2. Sicurezza e accesso

Obiettivo: con "Ispeziona elemento" non si deve poter leggere nessun dato e non deve comparire nessuna credenziale.

1. **Cloudflare Access davanti a tutto il dominio**, `/api/*` compreso. Senza login non viene servito nemmeno l'HTML. Policy: `Allow → Emails → <mia email>`, Identity Provider Google. Sessione lunga (es. 1 mese) per non dover rifare il login dal telefono.
2. **Controllo anche nel Worker (difesa in profondità)**: un middleware Hono verifica l'header `Cf-Access-Jwt-Assertion` con `jose`:
   - firma tramite JWKS `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`
   - `aud` uguale all'Application AUD tag
   - `email` uguale a quella ammessa
   Se uno di questi controlli fallisce, risponde `401`. Così le API restano chiuse anche se Access fosse configurato male.
3. **Nessun segreto nel frontend**: la chiave Gemini e il resto stanno in `wrangler secret`. Il bundle JS contiene solo codice UI.
4. **Dominio**: `tracchino.<account>.workers.dev`, coperto interamente da un'applicazione Access (Access supporta i domini `workers.dev`). I preview URL delle versioni vanno disattivati (`preview_urls = false`), così non esistono indirizzi alternativi scoperti.
5. **Foto su R2**: bucket privato, senza accesso pubblico né `r2.dev`; le foto si leggono solo tramite API autenticata.
6. **Niente CORS**: frontend e API sono sullo stesso origin.
7. **Sviluppo locale**: `wrangler dev` con una variabile `DEV_AUTH_BYPASS=true`, che vale **solo** in locale (assente in `wrangler.toml` di produzione).
8. **Backup**: D1 Time Travel (ripristino a un punto nel tempo) + export manuale `wrangler d1 export` + un endpoint `/api/export` (CSV/JSON).

> Nota: per attivare Zero Trust Free, Cloudflare può chiedere un metodo di pagamento anche se il piano è gratuito. Lo verifichiamo durante il setup.

---

## 3. Modello dati (bozza)

Importi in **centesimi (interi)**, quantità in **grammi / millilitri (interi)**, date ISO `YYYY-MM-DD`.

```
chains            id, name                                   -- Esselunga, Coop, Lidl…
stores            id, chain_id, name, address?, vat_number?  -- singolo punto vendita
product_groups    id, name                                   -- "Banane" (raggruppa marche diverse)
products          id, group_id?, name, brand?, barcode? UNIQUE,
                  unit ('g'|'ml'|'pz'),
                  package_amount?        -- g/ml per confezione (es. pasta 500)
                  avg_piece_amount?      -- g medi per pezzo (es. banana 120)
                  kcal_100, protein_100, fat_100, carbs_100, sugars_100  (nullable)
                  nutrition_source ('off'|'manual')?, created_at
product_aliases   id, chain_id, raw_text_norm, product_id, confirmations, last_seen
                  UNIQUE(chain_id, raw_text_norm)
receipts          id, store_id, date, total_printed_cents?, source ('manual'|'scan'), photo_key?, notes?
receipt_items     id, receipt_id, product_id, raw_text?,
                  packages?, pieces?, amount? -- confezioni comprate, pezzi per confezione (o sfusi), g/ml pesati
                  price_full_cents, discount_cents DEFAULT 0,
                  price_paid_cents            -- = full - discount
portions          id, product_id, name, amount   -- "1 banana" = 120 g
diary_entries     id, date, meal ('colazione'|'pranzo'|'cena'|'snack'),
                  product_id, amount, portion_id?, portion_qty?
```

Valori derivati, calcolati dalle query e non salvati:
- **Confezioni e pezzi sono cose diverse** (decisione dell'utente, 2026-10-03): `packages` = confezioni comprate (2 passate, 2 scatolette di sgombro); `pieces` = pezzi **in ogni confezione** (uova 6P → 6; carote 500 g → 6) oppure pezzi sfusi (6 banane). Pezzi totali = `packages` × `pieces` (confezioni assenti = 1): 2 confezioni di uova da 6 = 12 uova.
- **€/kg (o €/l)** = `price_paid / amount`. **€/pezzo** = `price_paid / pezzi totali`.
- **Prodotti a pezzi** (banane, uova, zucchine): il "Peso medio a pezzo" del prodotto e la porzione "Pezzo" sono la stessa cosa (2026-10-03). Impostare il peso crea o aggiorna la porzione; creare o modificare una porzione "Pezzo" imposta il peso. Nello scontrino si scrivono i pezzi, nel diario si usa la porzione "Pezzo"; la scorta si mostra in pezzi ("≈ 3 pezzi (195 g)").
- Quantità della riga (`shared/pricing.ts`, fissata dai test):
  - `amount` inserito → **misurata**;
  - `packages` × `package_amount` → **confezione**: è esatta, non stimata (2 × pasta 500 g = 1 kg). I pezzi dentro la confezione non cambiano il peso;
  - `package_amount` senza `packages` → si assume 1 confezione ed è **stimata** (nella UI "≈"): se ne hai comprate 2 e non lo scrivi, il €/kg risulta dimezzato;
  - pezzi totali × `avg_piece_amount` → **stimata** (6 banane × ~120 g);
  - altrimenti la quantità è sconosciuta (`null`, mai 0).
  - Con `package_amount` e `avg_piece_amount` entrambi presenti vince la confezione.
  - Le aggregazioni (Fase 2) partono da prezzo pagato e quantità grezzi, non dai €/kg già arrotondati.
- **Spesa divisa** (richiesta dell'utente, 2026-10-04): `receipts.split_count` (persone, predefinito 1) e `receipt_items.split_count` (da 1 al numero dello scontrino; `null` = come lo scontrino). La **mia parte** di una riga = prezzo pagato / persone; le somme partono dai centesimi grezzi e si arrotondano una volta sola. Usano la mia parte: spesa per giorno e settimana, medie e mediane, totale, "Dove vanno i soldi" e la scorta (1 kg diviso in 2 → 500 g). Restano sul prezzo intero: €/kg, €/pz, confronto tra negozi, costo per grammo del diario e precompilazione del prezzo. La lista della spesa scala delle confezioni comprate davvero. Un prodotto che non è mio non si inserisce nello scontrino. Nell'elenco e nel form dello scontrino l'importo in evidenza (in grassetto, e nel totale del giorno) è la mia parte; lo scontrino intero compare accanto, più piccolo (scelta dell'utente).
- **Costo per grammo di un prodotto** (per il diario): media ponderata degli acquisti degli ultimi N giorni, con l'ultimo prezzo pagato come alternativa (impostabile).

Aliases per **catena** e non per singolo negozio: lo stesso Esselunga in due città stampa le stesse abbreviazioni.

---

## 4. Funzionalità per fase

### Fase 0 — Setup e accesso
- Repo, Vite + React + TS, Hono, Drizzle, `wrangler.toml` con binding D1.
- Prima migrazione dello schema.
- Configurazione Access + middleware JWT, deploy, verifica dal telefono e dal PC.
- Pagina "chi sono" che mostra l'email autenticata (test end-to-end dell'autenticazione).
- **Fatto quando**: da una finestra in incognito senza login non si ottiene nulla né dalla pagina né da `/api/*`.

### Fase 1 — Spesa manuale
- Gestione catene, negozi e prodotti (crea, modifica, unisci duplicati).
- Nuovo scontrino: negozio + data, poi righe con **autocomplete del prodotto** (ricerca fuzzy), prezzo, sconto, confezioni, pezzi e quantità.
- Creazione di un nuovo prodotto direttamente dalla riga.
- Il totale si aggiorna man mano. Elenco degli scontrini con modifica ed eliminazione.
- UI pensata prima per il telefono (tastiera numerica, target grandi), usabile anche da desktop.
- Decisioni (2026-10-02):
  - "Unisci duplicati" vale per i **prodotti** (unità diverse non si uniscono). Catene e negozi hanno nomi univoci e si rinominano; per spostare uno scontrino su un altro negozio lo si modifica. L'unione di negozi verrà aggiunta solo se serve.
  - I gruppi si creano dal form prodotto e si rinominano o eliminano in fondo alla pagina Prodotti.
  - Le righe completamente vuote vengono ignorate. Il totale conta solo le righe complete e segnala quelle escluse.
  - Il prezzo si precompila con l'ultimo pagato in quel negozio (escluso lo scontrino in modifica) **solo per i prodotti confezionati** (`package_amount` impostato). Sfusi (banane a peso) e prodotti a pezzi in confezioni variabili (uova da 6 o da 12) mostrano solo il suggerimento "ultima volta X · €/pz". **Confezioni, pezzi e quantità non vengono mai precompilati né memorizzati sul prodotto.**
  - Uova e simili sono un solo prodotto: nella riga si indicano le confezioni e i pezzi per confezione (2 × 6), e si confronta il prezzo per uovo. (Prima, fino al 2026-10-03, i pezzi erano il totale delle uova: con 1 confezione il valore è lo stesso.)
  - Sicurezza: le scritture sono accettate solo dalla stessa origine (`Sec-Fetch-Site`/`Origin`), solo con `Content-Type: application/json`, fino a 256 KB.
- **Verifiche**: test sul calcolo di `price_paid`, €/kg ed €/pezzo (compresi i casi con quantità mancanti o stimate); test delle route CRUD (input non valido → 400); un e2e "crea uno scontrino con 3 righe → compare nell'elenco con il totale giusto".

### Fase 2 — Statistiche spesa (le stesse del foglio Google)
- Spesa per giorno e per settimana (ISO, lunedì–domenica), con grafici.
- Media e mediana giornaliera e settimanale, totale dello storico, calcolate su **tutti i giorni (e tutte le settimane) del periodo**, compresi quelli senza spesa (valore 0). Il periodo predefinito va dal primo scontrino a oggi, ed è filtrabile. Le mediane si calcolano in TS nel Worker (SQLite non ha `MEDIAN`; i volumi sono piccoli).
- Per prodotto o gruppo: andamento del €/kg nel tempo e **confronto tra negozi** (dove conviene comprare le banane).
- Frequenza di acquisto per prodotto.
- Decisioni (2026-10-02):
  - Media e mediana **settimanali su tutte le settimane** del periodo, comprese quelle parziali all'inizio e alla fine (scelta confermata). Nel grafico le settimane parziali sono attenuate, solo come promemoria visivo.
  - Confronto tra negozi: Σ pagato / Σ quantità (ponderato), su **una sola metrica**, cioè l'unità prevalente degli acquisti (€/kg, €/l o €/pz). €/kg ed €/l non si mescolano mai; "≈" segnala le quantità stimate.
  - Grafico del prezzo nel tempo: al massimo 3 negozi (la palette è validata per 3), sempre incluso il più conveniente.
  - Grafico giornaliero solo per periodi fino a 3 mesi; il grafico settimanale c'è sempre.
- **Verifiche**: dataset di fixture con risultati calcolati a mano (media e mediana con numero di giorni pari e dispari, settimane a cavallo di mese e anno, giorni senza spesa); test di confronto tra negozi con quantità stimate.

### Fase 3 — Scansione scontrino con AI (dettaglio in §5)
- Foto → estrazione → abbinamento con gli alias → schermata di revisione obbligatoria → salvataggio.
- **Verifiche**: test unitari di normalizzazione e fuzzy match; test della pipeline con il provider AI mockato; **eval** su scontrini reali in `fixtures/receipts/` (immagine + JSON atteso) con metriche di accuratezza su negozio, data, prezzi e righe abbinate (skill `receipt-eval`); test "la seconda scansione dello stesso scontrino abbina tutto con gli alias"; test R2 (la foto si salva solo alla conferma, eliminare lo scontrino la elimina, `/api/receipts/:id/photo` senza autenticazione → 401); test che la compressione resti sotto i 300 KB.

### Fase 4 — Nutrizione e barcode
- Scansione barcode dalla fotocamera: `BarcodeDetector` nativo, con `@zxing/browser` come fallback (Safari iOS).
- Proxy `/api/off/:barcode` verso Open Food Facts: nome, marca, valori per 100 g, salvati come precompilazione da confermare.
- Inserimento manuale dei valori per i prodotti sfusi.
- Decisioni (2026-10-03):
  - Il barcode si valida con la cifra di controllo (EAN-8/13, UPC-A/E, GTIN-14) sia nel form sia nell'API.
  - Un codice già nel catalogo apre quel prodotto (o lo usa nella riga dello scontrino) senza interrogare OFF.
  - I dati OFF riempiono solo i campi vuoti; i valori nutrizionali si sostituiscono solo su richiesta esplicita.
  - `nutrition_source = 'off'` finché i valori importati restano invariati; una modifica a mano → `manual`.
  - Gli avvisi di plausibilità sono informativi e non bloccano il salvataggio: le etichette possono essere strane (fibre, polioli). Tolleranza kcal: 20% o 20 kcal.
  - zxing si carica solo quando la fotocamera si apre su un browser senza `BarcodeDetector`.
- **Verifiche**: test del mapping da risposta OFF a prodotto (con campi mancanti, valori in kJ, unità ml); controllo di plausibilità dei valori (macro per 100 g ≤ 100 g; kcal ≈ 4·P + 9·G + 4·C con tolleranza → avviso).

### Fase 5 — Diario alimentare
- Inserimento per pasto: prodotto (autocomplete, prima i più frequenti e recenti), poi grammi **oppure** porzione × quantità.
- Gestione delle porzioni salvate per prodotto.
- Riepilogo giornaliero: kcal, proteine, grassi, carboidrati, zuccheri e **costo stimato** della giornata.
- Decisioni (2026-10-03):
  - Costo per grammo dagli scontrini: Σ pagato / Σ quantità (quantità come in `shared/pricing.ts`, stime comprese, segnalate con "≈") sugli acquisti degli **N giorni prima del giorno del diario** (N = 90 predefinito; 30/90/180/365 dalla pagina). Se non ce ne sono, l'ultimo prezzo fino a quel giorno (o il primo acquisto, per giorni precedenti). In alternativa si sceglie "ultimo prezzo". Le preferenze sono salvate nel browser (nessuna migrazione).
  - Il costo del giorno è la somma dei costi delle voci, ognuno arrotondato al centesimo (coincide con l'elenco a schermo).
  - Gli acquisti senza quantità nota non danno un costo per grammo; prodotto mai comprato → "n.d.".
  - Totali: somma dei valori noti con "≥" e il numero di voci senza dato; tutto ignoto → "n.d." (mai 0).
  - Porzione × quantità si salva come grammi (`amount`) più il riferimento alla porzione: modificare o eliminare la porzione non cambia lo storico.
  - Autocomplete: prima i prodotti mangiati più spesso negli ultimi 90 giorni, poi quelli comprati più spesso.
  - Barra in basso: Scontrini, Diario, Statistiche, Prodotti, Altro (Negozi e Account).
- **Verifiche**: test del calcolo dei macro (grammi e porzioni) e del costo per grammo (media ponderata e ultimo prezzo, prodotto mai acquistato → costo "n.d." e non 0).

### Fase 6 — Analisi e simulazioni
- Frequenza di consumo vs frequenza di acquisto per prodotto.
- Costo medio giornaliero e settimanale della dieta, costo per 100 kcal e per 10 g di proteine di ogni prodotto.
- **Simulazione**: "se sostituisco A con B (o cambio le quantità) nel periodo X" → differenza di costo e di macro.
- Decisioni (2026-10-03):
  - In Statistiche, vista "Dieta" accanto a "Spesa", con gli stessi periodi (predefinito: dal primo giorno del diario a oggi).
  - Le medie della dieta contano **solo i giorni registrati**: un giorno senza diario non è un giorno a costo 0 (diverso dalla spesa, dove i giorni senza scontrini valgono 0). A settimana = 7 × media giornaliera, indicata come stima.
  - **Il giorno in corso** resta fuori da medie, elenco e simulazione finché non sono registrati colazione, pranzo e cena (richiesta dell'utente, 2026-10-03): un giorno a metà sembrerebbe leggero. La pagina lo segnala.
  - Nell'elenco "Valore dei prodotti" non si ripete "comprato in X giorni (N kg)" (richiesta dell'utente).
  - Costi come nel diario (stessa modalità e finestra); le voci senza costo sono escluse e contate.
  - Costo per 100 kcal e per 10 g di proteine di ogni prodotto, al costo dell'ultimo giorno del periodo, non arrotondato al centesimo (sotto i 10 cent si mostrano 3 decimali). Il costo per 100 kcal della dieta usa solo le voci che hanno sia costo sia kcal.
  - La simulazione rifiuta prodotti in grammi contro prodotti in millilitri; un fattore piccolo lascia almeno 1 g.
  - Consumo e acquisti nello stesso periodo: grammi mangiati (e in quanti giorni) e grammi comprati ("≥" se alcune righe non hanno quantità, "≈" se stimate).
  - Simulazione: sostituire A con B (oppure A con A) moltiplicando i grammi per un fattore (0–10]. La differenza si calcola solo sulle voci toccate; è "n.d." se una di esse non ha il dato. Viene mostrata anche la media per giorno registrato.
- **Verifiche**: test della simulazione su un diario di fixture (sostituire A con A dà differenza 0; i risultati coincidono con il calcolo a mano).

### Fase 7 — Lista della spesa e scorte
Richiesta dell'utente (2026-10-03): prevedere quando finisce un prodotto in base al diario, suggerire cosa comprare, sapere ogni quanto si consuma una confezione e quanto costa al mese. La lista resta flessibile.
- **Scorta stimata** per prodotto = acquisti registrati nell'app − consumi del diario, a partire dal primo acquisto nell'app.
  - **Correzione della scorta** (aggiunta il 2026-10-03 su richiesta dell'utente, che mangia anche con altri e segna solo le proprie porzioni; sostituisce la scelta iniziale "nessuna correzione"): "ne ho ancora X" oppure "finito". Conta solo l'ultima; da lì si riparte con gli acquisti e il diario successivi (nello stesso giorno, quelli registrati dopo la correzione). Vale anche per prodotti mai comprati nell'app. Un prodotto segnato "finito" viene suggerito anche se non è nel diario recente (1 confezione), finché non lo si ricompra o lo si rifiuta.
  - Quantità degli acquisti come in `shared/pricing.ts` (confezioni × peso della confezione, pesata o stimata con "≈").
  - Un acquisto con quantità sconosciuta rende sconosciuta la scorta. Prodotti mai comprati nell'app → nessuna previsione.
  - Nello stesso giorno l'acquisto viene prima del consumo. La scorta non scende mai sotto 0: aver mangiato più del comprato vuol dire che c'era altra scorta, ignota.
- **Consumo giornaliero** (dal 2026-10-13, richiesta dell'utente: il burro di arachidi passato da 50 a 30 g al giorno risultava a 40,8 g e "finiva in 4 giorni"): finestra di **14 giorni**, media **pesata** dei grammi dei giorni registrati, con oggi che pesa 14, ieri 13 … 13 giorni fa 1; quantità a pasto e giorno tipico sono mediane pesate allo stesso modo (burro di arachidi: 36,2 g al giorno, 30 g a pasto). Prima (fino al 2026-10-12): grammi mangiati negli ultimi 30 giorni / giorni registrati nel diario dalla prima volta che il prodotto è stato mangiato in quella finestra (yogurt 4 × 200 g in 4 giorni registrati → 200 g/giorno, non 160 contando anche il giorno prima). Come nell'analisi della dieta, un giorno senza diario non conta. **Il giorno in corso** conta solo se è finito nel diario (colazione, pranzo e cena registrati) o se il prodotto è già stato mangiato oggi: il riso prima di cena non è "non mangiato oggi" (richiesta dell'utente, 2026-10-03). Si mostra quanto se ne mangia **a pasto** (mediana dei pasti che lo contengono: riso 100 g), non la media al giorno, che resta solo per previsioni e consumo mensile. Con meno di **3 giorni registrati** dalla prima volta che il prodotto è stato mangiato, niente previsione né consumo mensile: un solo pasto di tonno (224 g) non vuol dire 224 g al giorno.
- **Previsione**: giorni rimasti = scorta / consumo giornaliero; data in cui finisce. Fasce di urgenza: **finito** (scorta 0), **entro 2 giorni**, **entro 7 giorni**. Oltre i 7 giorni non si suggerisce. Una scorta a 0 è "finito" anche con meno di 3 giorni di diario.
- **Quali finiti si suggeriscono** (2026-10-12, segnalazione dell'utente: "tantissimi suggerimenti senza motivo", dovuti a prodotti comprati una volta e finiti, o a marche abbandonate, suggeriti per sempre): un prodotto finito si suggerisce solo se è stato mangiato in almeno **3 giorni** degli ultimi 30 e l'ultima volta **negli ultimi 14 giorni** (oggi compreso), oppure se l'utente l'ha segnato "finito" e da allora non l'ha ricomprato (scelta dell'utente). "Entro 2 / 7 giorni" si suggerisce sempre.
- **Rifiutare un suggerimento**: "Non ora" lo nasconde per 7 giorni (oggi compreso), "Non suggerire" finché non lo si ricompra; salvare uno scontrino che lo compra annulla entrambi. Nei Suggeriti vengono prima "entro 2 giorni", poi "Finiti", poi "entro una settimana"; se ne vedono 5, gli altri con "Mostra tutti".
- **Quantità suggerita** in confezioni = consumo tipico di un giorno in cui il prodotto si mangia (mediana) / peso della confezione, arrotondato per eccesso, almeno 1 (tonno: 224 g in un pasto, confezione 112 g → 2). Senza peso della confezione: nessuna quantità. Si modifica a mano.
- **Lista**: contiene solo ciò che l'utente sceglie. Sopra, "Suggeriti" per urgenza con "+ aggiungi" e quantità modificabile; si aggiunge anche qualsiasi prodotto o una voce libera ("candele"). I prodotti già in lista non compaiono nei suggeriti. Si spunta per togliere.
- **Scontrino salvato** (nuovo, scansionato o manuale): le voci in lista dello stesso prodotto o dello **stesso gruppo** (altra marca) scalano delle confezioni comprate e spariscono a 0; una riga senza confezioni indicate vale 1 (come in `shared/pricing.ts`), una voce senza confezioni sparisce con qualsiasi acquisto. Le voci libere restano. Modificare uno scontrino già salvato non tocca la lista. Al massimo 500 voci.
- **Consumi**: per ogni prodotto mangiato negli ultimi 14 giorni (30 fino al 2026-10-12), frequenza ("mangiato in X giorni su Y registrati"), consumo al giorno, "1 confezione ogni N giorni", confezioni al mese (30 giorni) e costo al mese = consumo × 30 × costo per grammo (stesse regole e preferenze del diario, "n.d." se mai comprato).
- Prodotti che non finiscono nel diario (detersivi, spezie): solo a mano (scelta dell'utente).
- Unione di prodotti: le voci in lista passano al prodotto che resta; se c'erano entrambi, una sola voce con le confezioni sommate.
- UI (riorganizzata il 2026-10-03 su richiesta dell'utente):
  - barra in basso: **Diario** (apertura dell'app), **Spesa** (Lista | Scontrini, con due pulsanti fluttuanti quadrati in basso a destra: fotocamera sopra, "+" sotto), **Statistiche** (Spesa | Dieta), **Altro** (Prodotti, Negozi; icona dell'account in alto a destra, solo qui, con email e stato del database);
  - le scorte appartengono ai prodotti: nell'elenco dei prodotti, al posto di kcal e acquisti, il prezzo dell'ultimo acquisto (a confezione, a pezzo o al kg) e quanto ne resta, anche per i prodotti comprati e non ancora mangiati (fagioli 2 × 240 g → 480 g); "Finito" è un'etichetta color sabbia tenue, non rossa;
  - i consumi stanno in Statistiche → Spesa: il costo al mese ai consumi attuali tra i riquadri, e quantità a pasto, confezioni e costo al mese dentro "Dove vanno i soldi", senza la frequenza (la vista Consumi separata è stata tolta su richiesta dell'utente);
  - nelle liste di prodotti (Prodotti, Statistiche, Diario) la marca è un po' più piccola del nome; la scorta sta su una riga sola ("≈ 3 pz (195 g)").
  - scheda prodotto: prima la confezione (peso o volume) e il prezzo a confezione dell'ultimo acquisto, con €/kg; poi scorta (con correzione) e consumi; poi prezzi nel tempo e negozi, porzioni, dati del prodotto;
  - nei Suggeriti della lista resta "Restano 200 g · finisce domani" (scelta dell'utente).
- **Verifiche**: test della scorta e della previsione calcolati a mano sui dati reali (yogurt 1 kg − 4 × 200 g → 200 g, finisce domani; chia 90 g a 15 g/giorno → 6 giorni; avena 300 g a 50 g/giorno → 6 giorni; tonno 2 × 112 g mangiati → finito, 2 confezioni suggerite); scorta mai negativa; giorni senza diario esclusi; route della lista (400/401); scontrino salvato → voce scalata o rimossa, anche per un'altra marca dello stesso gruppo; e2e "suggerito → aggiunto → scontrino → sparisce".

### Fase 8 — Alimenti e varianti (al posto dei gruppi)
Richiesta dell'utente (2026-10-12): i gruppi sono scomodi. Banane sfuse e Chiquita hanno gli stessi valori ma richiedono un gruppo per confrontare i prezzi; tre marche di yogurt greco (e due di fiocchi d'avena) diventano tre prodotti mangiati di rado, e questo falsa frequenza, consumi, previsioni e lista.
- Il concetto principale è l'**alimento** ("Yogurt greco", "Banane"); marche e confezioni sono **varianti** ("Neogal 1 kg", "Chiquita", "sfuse"). Ogni prodotto è variante di un alimento; i gruppi spariscono (il gruppo "Banane" diventa un alimento).
- **Valori nutrizionali e peso medio a pezzo** sull'alimento; una variante li eredita, oppure ha "Valori propri" (tutta la tabella insieme, non campo per campo: scelta dell'utente). Il peso a pezzo ereditato permette di sommare in grammi varianti a peso e a pezzi (banane sfuse in g, Chiquita a pezzi).
- **Scorte, consumi, previsioni, suggerimenti e lista** per alimento, sommando le varianti; anche "Non ora" / "Non suggerire" valgono per l'alimento.
- **Prezzi**: confronto tra varianti e negozi sempre disponibile per alimento, e per singola variante.
- **Diario e scontrino**: si sceglie sempre la variante (scelta dell'utente), da un **elenco unico** che mostra le varianti raggruppate per alimento con la scorta accanto. Scegliere una variante finita mostra un **avviso**, senza bloccare.
- **Migrazione**: ogni prodotto diventa un alimento con una variante (il gruppo Banane un alimento con due). Poi l'app **propone unioni da confermare** (nomi simili: yogurt greco, fiocchi d'avena, piselli, uova…); niente unioni automatiche.
- Passi, ciascuno in produzione da solo: (1) suggerimenti ✅ (vedi Fase 7); (2) schema e migrazione ✅; (3) proposte di unione ✅; (4) scorte, consumi, lista e prezzi per alimento ✅; (5) elenco unico con avviso nel diario e nello scontrino ✅.
- Decisioni del passo 2 (2026-10-12):
  - la tabella `product_groups` diventa `foods` (rename, niente ricostruzione di `products`); valori sull'alimento, `products.own_values` per la variante; la vista `product_facts` dà i valori effettivi a tutte le letture;
  - "valori" = valori nutrizionali **e** peso medio a pezzo, sempre insieme;
  - nel form del prodotto: "Alimento" (esistente o nuovo), "Nome dell'alimento" (rinominarlo vale per tutte le varianti) e, se l'alimento ha altre varianti, "Valori propri di questa variante". Senza valori propri, i campi mostrano e modificano i valori dell'alimento, per tutte le varianti;
  - un prodotto nuovo senza alimento scelto entra nell'alimento con lo stesso nome (maiuscole a parte), altrimenti ne crea uno; se entra senza valori, eredita quelli dell'alimento;
  - le varianti di un alimento sono tutte in millilitri oppure tutte in grammi/pezzi;
  - un alimento senza più varianti viene eliminato; la sezione "Gruppi" della pagina Prodotti non esiste più;
  - "Pezzo" segue il peso a pezzo effettivo: cambiarlo sull'alimento aggiorna le porzioni "Pezzo" delle varianti che lo ereditano (se coincidevano col vecchio peso);
  - (2026-10-13) nel form la scelta è "Valori nutrizionali e peso a pezzo: uguali per tutti i prodotti «X» (N) / solo per questo prodotto": l'utente vuole poter dare valori propri a un prodotto (burro e crema di arachidi, tonni diversi), ma "Valori propri" non era chiaro;
  - migrazione: ogni gruppo diventa un alimento, ogni altro prodotto un alimento col suo nome; i valori dell'alimento vengono dalla prima variante con valori, il peso a pezzo dalla prima che lo ha; una variante con valori diversi li tiene come propri (Chiquita: 150 g a pezzo contro 120).

- Valori scritti a mano (2026-10-25, richiesta dell'utente; sostituisce "se li modifichi, cambiano per tutti"): i valori nutrizionali e il peso a pezzo scritti o importati da Open Food Facts valgono **solo per quel prodotto**. Un prodotto nuovo senza valori eredita quelli dell'alimento; uno che li riceve (a mano o dal barcode) li tiene come propri; modificare i valori ereditati li rende propri. I valori dell'alimento cambiano solo con un'azione esplicita ("Modifica per tutti i prodotti"), oppure se il prodotto è l'unico dell'alimento. Anche la porzione "Pezzo" di un prodotto che condivide l'alimento cambia solo il suo peso a pezzo. Il Worker applica la stessa regola (`updateFood` per l'alimento).

- Decisioni del passo 3 (2026-10-13): in Prodotti, riquadro "Prodotti uguali" → "Cerca prodotti da unire" (solo su richiesta, al massimo 10 ricerche al giorno, contate a parte dalle scansioni). Gemini riceve nomi degli alimenti, unità e prodotti (nome e marca) e propone gruppi dello stesso cibo, anche con nomi in un'altra lingua; il Worker tiene solo alimenti esistenti, ognuno in un gruppo, con la stessa unità (g/pezzi oppure ml). Ogni proposta: nome modificabile, alimenti da spuntare, "Unisci N" o "Non sono lo stesso alimento". Unire non cambia i valori noti di nessun prodotto: chi li ha diversi da quelli dell'alimento che resta (il primo con valori) li tiene come propri; chi non ne ha prende quelli dell'alimento. Gli alimenti rifiutati, o lasciati fuori da un'unione, non vengono più proposti insieme.
- Decisioni del passo 4 (2026-10-13): scorte, consumi, previsioni, suggerimenti e costo al mese sono per alimento. Scorta dell'alimento = somma delle varianti comprate o corrette (una variante mai comprata non conta; una comprata senza quantità rende la scorta sconosciuta). Consumo = diario di tutte le varianti. Il suggerimento aggiunge alla lista la variante comprata per ultima (altrimenti l'ultima mangiata) e ne usa la confezione; il costo al grammo somma gli acquisti di tutte le varianti. "Non ora" / "Non suggerire" valgono per l'alimento e un acquisto di qualsiasi variante li annulla. L'elenco dei prodotti mostra la scorta e il prezzo di ogni prodotto; la scheda prodotto mostra la scorta del prodotto e, se l'alimento ha più prodotti, quella di tutti insieme; consumi e frequenza sono dell'alimento.

- Decisioni del passo 5 (2026-10-13): nel diario (aggiunta e "↻ Ripeti") e nello scontrino la ricerca del prodotto include il nome dell'alimento e mostra i prodotti raggruppati sotto il loro alimento (tutti i prodotti dell'alimento, prima quelli trovati; l'intestazione solo se l'alimento ne ha più di uno). Nel diario accanto a ogni prodotto c'è la sua scorta ("Finito" o quanto ne resta); scegliendo un prodotto finito compare un avviso, che non blocca, con i pulsanti per usare un'altra marca dello stesso alimento ancora in casa. Nello scontrino solo il raggruppamento (scelta dell'utente, "per adesso"). Nei dialog l'elenco dei risultati sta nel flusso del dialog (prima veniva tagliato).

---

## 5. Scansione scontrino — progetto dettagliato

### Flusso
1. **Foto**: `<input type="file" accept="image/*" capture="environment">`. Il client ridimensiona l'immagine (lato lungo circa 2000 px, JPEG ~0.8) prima dell'upload.
2. **`POST /api/receipts/scan`**: il Worker invia l'immagine al modello vision con **output strutturato (JSON schema)**:
   ```
   { store: { name, address?, vat_number? }, date, total?,
     lines: [{ raw_text, price, qty_hint?, weight_hint?, unit_price_hint?,
               discount?: { raw_text, amount } }] }
   ```
   I pezzi stampati nel testo della riga (es. "UOVA FRESCHE 6P") li estrae l'AI come `qty_hint` a ogni scansione: non vengono salvati nell'alias, perché lo stesso prodotto può comparire con confezioni diverse.
   Il prompt chiede di agganciare le righe di sconto ("SCONTO", "-0,50", "PROMO") alla riga del prodotto a cui si riferiscono, e di riportare quantità o peso **solo se stampati**.
3. **Riconoscimento del negozio**: prima per P.IVA (affidabile), poi per somiglianza su nome e indirizzo. Se il negozio non esiste ancora lo crei in revisione.
4. **Abbinamento delle righe** (vedi sotto).
5. **Schermata di revisione** già compilata (obbligatoria, niente salvataggio automatico):
   - 🟢 abbinamento da alias, 🟡 proposta (fuzzy/AI) da confermare, 🔴 nessuna proposta o nuovo prodotto.
   - Per ogni riga puoi cambiare il prodotto, correggere prezzo e sconto e aggiungere confezioni, pezzi o peso.
   - **Controllo di coerenza**: la somma delle righe meno gli sconti viene confrontata con il totale stampato; se non coincidono compare un avviso.
6. **Salvataggio**: scontrino + righe; per ogni riga confermata si crea o aggiorna l'alias `(chain_id, raw_text_norm) → product_id` (con `confirmations++`).

### Abbinamento abbreviazioni → prodotti
`raw_text_norm` = maiuscolo, spazi compressi, punteggiatura normalizzata, codici IVA o reparto finali rimossi.

1. **Alias esatto** sulla catena → 🟢 automatico.
2. **Similarità testuale** (trigrammi / Jaro-Winkler) contro nomi prodotto, alias della stessa catena e alias di altre catene → top 5 candidati con punteggio.
3. **Secondo giro AI (solo testo, economico)**: per le righe non 🟢 si inviano `raw_text`, catena e i candidati. Il modello sceglie un candidato o "nuovo prodotto" (con un nome proposto) e indica una confidenza.
4. Colore finale: punteggio alto e accordo tra fuzzy e AI → 🟡 preselezionato; disaccordo o punteggio basso → 🔴.

### Provider AI
Interfaccia `ReceiptExtractor` con due implementazioni intercambiabili:

| | Gemini API (principale) | Workers AI (riserva) |
|---|---|---|
| Modello | Gemini Flash / Flash-Lite (versione corrente) | `llama-4-scout-17b-16e-instruct` o `mistral-small-3.1-24b-instruct` |
| Free tier | Flash-Lite ~500 richieste/giorno, Flash ~20/giorno (set. 2026) | 10.000 neuroni/giorno; uno scontrino costa nell'ordine delle decine o centinaia di neuroni |
| Note | OCR migliore, output JSON strutturato nativo. I dati gratuiti possono essere usati da Google per migliorare i modelli (accettato) | Nessuna chiave esterna, ma qualità OCR su scontrini italiani da verificare |

Il tuo consumo: 3 scontrini al giorno × 2 chiamate = circa 6 richieste al giorno, entro i limiti di entrambi. Il nome del modello sta in configurazione (`AI_PROVIDER`, `GEMINI_MODEL`), perché i nomi cambiano spesso. Nel Worker c'è anche un limite di sicurezza (es. 30 scansioni al giorno).

**Decisione (2026-10-03)**: Workers AI come riserva è **rimandato**. Gemini Flash-Lite ha estratto e abbinato al 100% i primi scontrini reali, il client riprova una volta su 500/503 e la quota è circa 80 volte l'uso previsto. L'interfaccia `ReceiptAi` resta pronta: la riserva si aggiunge se compaiono indisponibilità ripetute o problemi di quota.

**Decisione (2026-10-03, segnalazione dell'utente sullo scontrino Eurospin)**:
- Ogni riga stampata è 1 confezione. Le righe con la stessa descrizione normalizzata, consecutive o no, diventano **una sola riga** in revisione: importi, sconti e **confezioni** sommati ("CECI 400g" × 2 → 2 confezioni; "UOVA 6P" × 2 → 2 confezioni da 6 pezzi). Le righe pesate si uniscono solo con righe pesate (grammi sommati).
- Una riga di quantità ("2 PZ x 1,99 EUR/PZ") indica le **confezioni** ed è stampata **sopra** il suo prodotto. Il modello la trascrive come riga a sé (`kind: "quantity"`) e il Worker la aggancia al prodotto sotto (o, in mancanza, a quello sopra) solo se quantità × prezzo unitario = importo; altrimenti la scarta.
- I pezzi per confezione vengono solo dal testo stampato ("6P", "X4").

**Decisione (2026-10-03)**: porzione **"Confezione"** predefinita per i prodotti in g/ml con peso della confezione. Si crea con il prodotto o quando il peso viene impostato o cambia, se il prodotto non ne ha già una (nome uguale, maiuscole a parte). Se il peso cambia, la porzione lo segue solo se coincideva col peso precedente: una ridimensionata a mano non si tocca. Lo storico del diario resta in grammi.

**Da verificare in Fase 3**: limiti effettivi del free tier in AI Studio per l'account e la regione (Italia), e un confronto di qualità tra i due provider su 5–10 scontrini reali di negozi diversi.

### Foto dello scontrino — compressa e salvata su R2
- **Compressione nel client, prima dell'upload**: lato lungo circa 2000 px, scala di grigi, WebP (fallback JPEG) con qualità ~0.7. Obiettivo: ≤ 300 KB a foto. **La stessa immagine** va all'AI e su R2, così ciò che salvi corrisponde a ciò che il modello ha letto. La risoluzione si tara con `receipt-eval`: la si riduce finché l'accuratezza non cala.
- **Storage**: bucket R2 **privato** (nessun dominio pubblico, nessun `r2.dev`), binding `RECEIPT_PHOTOS`. Chiave `receipts/<receipt_id>.webp`. La foto si carica solo al salvataggio dello scontrino confermato: le scansioni abbandonate non lasciano file orfani.
- **Accesso**: solo tramite `GET /api/receipts/:id/photo`, dietro il middleware di autenticazione. Nella schermata di revisione e nel dettaglio dello scontrino la foto si vede accanto alle righe.
- **Eliminazione**: cancellare lo scontrino cancella anche la foto.
- **Spazio**: 3 foto al giorno × 300 KB ≈ 330 MB all'anno, contro i 10 GB gratuiti di R2.
- Schema: `receipts.photo_key?`.

---

## 6. Struttura del repository

```
/src              frontend React (routes, components, hooks, api client)
/worker           Hono app: routes/, middleware/auth.ts, services/ (stats, matching, ai/)
/db               schema Drizzle + migrations/
/shared           tipi e schemi Zod condivisi tra frontend e Worker
wrangler.toml
```

Livelli di verifica (dettagli in `CLAUDE.md` e nella skill `verify`):
1. `tsc --noEmit` (strict) + ESLint
2. Vitest per la logica pura (normalizzazione, fuzzy match, statistiche, calcolo costi)
3. Vitest + `@cloudflare/vitest-pool-workers` per le route, su un D1 locale reale con le migrazioni applicate; compresi i **test di autenticazione** (JWT assente, firma errata, `aud` errato, email diversa → 401)
4. Playwright e2e sui flussi principali, viewport mobile e desktop
5. Build di produzione + controllo che nel bundle non ci siano segreti
6. Dopo il deploy: smoke test di `/api/*` senza login → deve rispondere 401/302

---

## 7. Costi (tutto sul piano gratuito)

| Servizio | Limite free | Uso previsto |
|---|---|---|
| Workers | 100k richieste/giorno | poche centinaia |
| D1 | 5 GB, 5M letture/giorno, 100k scritture/giorno | MB, poche migliaia |
| Access (Zero Trust Free) | 50 utenti | 1 |
| Gemini API free | ~20–500 richieste/giorno a seconda del modello | ~6 |
| Workers AI | 10k neuroni/giorno | riserva |
| Open Food Facts | gratuito (rispettare il rate limit, User-Agent identificativo) | pochi |
| R2 (foto scontrini) | 10 GB, 1M scritture e 10M letture al mese | ~330 MB/anno |
| Dominio | `*.workers.dev` protetto da Access | — |

---

## 8. Decisioni sui punti aperti (2026-10-02)

1. **Media e mediana**: calcolate su tutti i giorni e tutte le settimane del periodo, compresi quelli a 0.
2. **Dominio**: `*.workers.dev` + Access.
3. **Gruppi di prodotto**: sì, facoltativi. Statistiche per prodotto e per gruppo.
4. **Foto degli scontrini**: compresse nel client e salvate su R2 privato (§5).

## 9. Da verificare durante il setup
- Se Zero Trust Free chiede una carta di pagamento.
- Limiti effettivi del free tier Gemini in AI Studio per l'Italia.
- Che Access copra davvero sia la pagina sia `/api/*` su `workers.dev` (test in incognito + `curl`).
