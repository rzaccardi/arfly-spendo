# Spendo API — Contratto `/v1` (completo)

Contratto ufficiale per l’integrazione SaaS (es. History su `manage.historyroma3z.it`) con **Spendo Banking Hub**.  
Derivato dalle route in `src/api/routes/*`, dagli serializer in `src/domain/*` e dalla config runtime. **Non inventare endpoint** oltre a quelli elencati qui.

OpenAPI interattivo (quando l’API è in esecuzione): `GET /docs`.

---

## 1. Base URL

| Ambiente | URL |
| --- | --- |
| Locale (default) | `http://localhost:3000` |
| Produzione / staging | URL fornito da arfly (stesso path `/v1/...`) |

Prefisso API: **`/v1`**. Health: `GET /health` (senza auth).

---

## 2. Autenticazione

```http
Authorization: Bearer spk_<secret>
```

- Chiavi emesse per **application** (seed / bootstrap / Admin UI).
- Solo il **prefix** è usato per lookup; il secret è hashed (argon2).
- Chiavi scadute o revoke → `401 unauthorized`.
- **Non** usare PAT Fintable, cookie admin, né `ADMIN_API_KEY`.

---

## 3. Permessi

Permessi ammessi (`src/auth/permissions.ts`):

| Permesso | Endpoint tipici |
| --- | --- |
| `accounts:read` | `GET /v1/tenants`, `GET /v1/accounts`, `GET /v1/accounts/:id`, `GET /v1/sync/status` |
| `balances:read` | `GET /v1/accounts/:id/balances`, `GET /v1/summary`, `GET /v1/cashflow` |
| `transactions:read` | `GET /v1/transactions`, `GET /v1/transactions/:id`, `GET /v1/transactions/export` |
| `sync:request` | `POST /v1/sync/request` |

I permessi sono concessi **per tenant** (`application_tenant_permissions`).

---

## 4. Risoluzione tenant

Ogni application ha uno o più tenant consentiti.

| Caso | Comportamento |
| --- | --- |
| **Un solo tenant** con il permesso richiesto | `tenant_id` **opzionale** — Spendo usa quel tenant |
| **Più tenant** | `tenant_id` (UUID) **obbligatorio** in query o body → altrimenti `400 bad_request` |
| Tenant non consentito | `403 forbidden` |
| Risorsa di altro tenant (ID forgiato) | `404 not_found` (nessuna leak di esistenza) |

Helper usato dalle liste: `resolveListTenantFilter` / `resolveTenantId` in `src/auth/context.ts`.

---

## 5. Importi (critico)

- Sempre **stringhe decimali**, mai number JSON: `"5240.12"`, `"-4.50"`.
- Negativo = uscita (stessa convenzione Fintable).
- Valute **mai** sommate tra loro (summary/cashflow sono keyed by currency).
- Storage Postgres `NUMERIC`; API non usa float.

---

## 6. Paginazione (cursor)

Usata da `GET /v1/transactions` (JSON).

```json
{
  "pagination": {
    "next_cursor": "eyJjcmVhdGVkQXQiOiIyMDI2LTA3LTI0VDEwOjAwOjAwLjAwMFoiLCJpZCI6IjU1MGUwNDAwLWUwMjktNDRjMS05NDE0LTFhZDYwNzI4YWUxMiJ9",
    "has_more": true
  }
}
```

- Cursor opaco (base64url di `{ createdAt, id }`).
- Ordine: `created_at DESC`, `id DESC`.
- `limit` default **50**, max **200** (Zod sulla query). Export CSV fino a **5000** righe.
- Passare `cursor=<next_cursor>` nella richiesta successiva finché `has_more` è `true`.
- Cursor invalido → `400 bad_request`.

---

## 7. Rate limit

| Parametro | Default |
| --- | --- |
| `API_RATE_LIMIT_MAX` | `120` |
| `API_RATE_LIMIT_TIME_WINDOW_MS` | `60000` (1 minuto) |

Chiave: header `Authorization` (altrimenti IP). Superato il limite → `429` (envelope Fastify rate-limit / `rate_limited` dove applicabile).

**Cooldown:** `POST /v1/sync/request` ha anche cooldown **5 minuti** per connection (`429 rate_limited`).

Con `request_provider_sync: true`, Fintable Office sync ha rate limit proprio (~1/ora); Spendo rispetta `Retry-After`.

---

## 8. Envelope errori

```json
{
  "error": {
    "code": "forbidden",
    "message": "Tenant not permitted for this application",
    "details": {}
  }
}
```

| HTTP | `code` tipico |
| --- | --- |
| 400 | `bad_request`, `validation_error` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 429 | `rate_limited` |
| 500 | `internal_error` |

Validazione Zod: `details` = output di `error.flatten()`.

---

## 9. Freshness / sync

Campi utili per sapere se i dati sono aggiornati:

| Campo | Dove |
| --- | --- |
| `data_freshness_at` / `last_successful_sync_at` | `GET /v1/sync/status` → `connections[]` |
| `last_sync_at`, `last_sync_attempt_at`, `last_error` | stesso |
| `last_update_at` | `GET /v1/summary` |
| `last_provider_update_at` | conto (`GET /v1/accounts`) |
| Cron worker | default `SYNC_CRON=*/15 * * * *` (ogni 15 min) |

`data_freshness_at` = alias di `last_successful_sync_at`.

---

## 10. Endpoint — riferimento completo

### 10.1 `GET /health`

**Auth:** nessuna.

```json
{
  "status": "ok",
  "service": "Spendo",
  "company": "arfly"
}
```

---

### 10.2 `GET /v1/tenants`

**Permesso:** preferibilmente `accounts:read` (se assente, lista i tenant a cui l’app ha *qualsiasi* grant).

```json
{
  "data": [
    {
      "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "name": "History Roma 3Z",
      "legal_name": "History Roma 3Z S.r.l.",
      "vat_number": "IT12345678901",
      "status": "active",
      "created_at": "2026-01-15T09:00:00.000Z",
      "updated_at": "2026-03-01T12:30:00.000Z"
    }
  ]
}
```

---

### 10.3 `GET /v1/tenants/:id`

**Params:** `id` UUID.

```json
{
  "data": {
    "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "name": "History Roma 3Z",
    "legal_name": "History Roma 3Z S.r.l.",
    "vat_number": "IT12345678901",
    "status": "active",
    "created_at": "2026-01-15T09:00:00.000Z",
    "updated_at": "2026-03-01T12:30:00.000Z"
  }
}
```

---

### 10.4 `GET /v1/accounts`

**Permesso:** `accounts:read`

**Query:**

| Param | Tipo | Note |
| --- | --- | --- |
| `tenant_id` | UUID | obbligatorio se multi-tenant |
| `currency` | string(3) | es. `EUR` |
| `status` | string | es. `active` |

```json
{
  "data": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440001",
      "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "provider_connection_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "external_account_id": "acc_fintable_abc123",
      "name": "Conto corrente operativo",
      "iban": "IT60X0542811101000000123456",
      "currency": "EUR",
      "account_type": "checking",
      "status": "active",
      "last_provider_update_at": "2026-10-20T18:45:00.000Z",
      "created_at": "2026-02-01T10:00:00.000Z",
      "updated_at": "2026-10-20T18:45:00.000Z"
    }
  ]
}
```

**Controparte e dettagli bancari (dal 12/2026, campi additivi).** Spendo chiede a Fintable il
payload grezzo della banca (`?include=raw`) e ne ricava:

| Campo | Significato |
| --- | --- |
| `counterparty_name` | nome strutturato della controparte quando la banca lo manda (`creditorName` per le uscite, `debtorName` per le entrate); se manca, il nome estratto dalla causale di un bonifico italiano (vedi `remittance_purpose`); altrimenti, come prima, il `merchant` di Fintable |
| `counterparty_iban` | IBAN (o altro identificativo del conto) della controparte. **Uscita** (`amount` < 0) → conto del beneficiario (`creditorAccount`); **entrata** (`amount` > 0) → conto di chi paga (`debtorAccount`). Il lato opposto è il conto stesso e non viene mai usato. Senza spazi, maiuscolo |
| `value_date` | data valuta della banca (`valueDate`) se presente, altrimenti come prima |
| `bank_details.direction` | `debit` (uscita) o `credit` (entrata): dall'indicatore della banca se c'è, altrimenti dal segno di `amount` |
| `bank_details.payer_name` / `bank_details.payer_iban` | chi **invia** i soldi: in un'uscita siamo noi, in un'entrata la controparte |
| `bank_details.payee_name` / `bank_details.payee_iban` | chi **riceve** i soldi: in un'uscita la controparte, in un'entrata noi |
| `bank_details.counterparty_name_source` | `structured` (campo della banca), `remittance` (estratto dalla causale, meno affidabile) o `null` |
| `bank_details.counterparty_bic` | BIC della banca della controparte (`creditorAgent` / `debtorAgent`) |
| `bank_details.ultimate_counterparty_name` | beneficiario / ordinante effettivo (`ultimateCreditor` / `ultimateDebtor`) |
| `bank_details.remittance_information` | causale completa non strutturata (`remittanceInformationUnstructured`, o le righe di `…UnstructuredArray` unite da spazio) |
| `bank_details.remittance_information_structured` | riferimento strutturato (es. RF creditor reference) |
| `bank_details.end_to_end_id` | identificativo end-to-end del bonifico SEPA; `null` se la banca manda il segnaposto `NOTPROVIDED` |
| `bank_details.mandate_id` / `creditor_id` | mandato SDD e identificativo creditore SEPA (addebiti diretti) |
| `bank_details.bank_transaction_code` | codice ISO 20022 (`PMNT-ICDT-ESCT`, …) |
| `bank_details.proprietary_bank_transaction_code` | codice operazione proprietario della banca |
| `bank_details.purpose_code` | purpose code ISO (es. `SUPP`, `SALA`, `TAXS`) |
| `bank_details.merchant_category_code` | MCC per i pagamenti con carta |
| `bank_details.provider_transaction_id` | id del movimento presso la banca (`transactionId` / `internalTransactionId`) |
| `bank_details.entry_reference` | riferimento di registrazione della banca |
| `bank_details.additional_information` | testo aggiuntivo libero della banca |
| `bank_details.remittance_purpose` | la parte "PER …" di un bonifico italiano, estratta dalla causale (es. `SALDO FATTURA 154`) |
| `bank_details.invoice_references` | numeri di fattura citati nella causale, in ordine e senza doppioni (`["154", "170"]`); lista vuota se non ce ne sono. Valgono solo i numeri subito dopo una parola come fattura/ft./factura/invoice, quindi date, TRN e importi non vengono presi |
| `bank_details.transaction_reference` | il TRN di un bonifico italiano, estratto dalla causale |

**Chi paga e chi riceve.** Il nostro lato usa il nome che la banca indica per il titolare; se manca
(es. UniCredit), il `legal_name` del tenant. L'IBAN è quello del payload, altrimenti quello del conto.
Il lato della controparte coincide con `counterparty_name` / `counterparty_iban`. Un lato resta `null`
quando la banca non lo dà (l'IBAN della controparte oggi non arriva da nessuna banca; commissioni e F24
non hanno controparte).

**Causale dei bonifici italiani.** Alcune banche (es. UniCredit via Enable Banking) non mandano la
controparte in modo strutturato, ma la scrivono nella causale:
`… A  <beneficiario> PER  <motivo> TRN  <trn> …` per le uscite e `… DA  <ordinante> PER  <motivo> TRN  <trn> …`
per le entrate. Spendo ne estrae nome, motivo e TRN solo se la parola chiave corrisponde al verso
(`A` per le uscite, `DA` per le entrate); F24, commissioni, SDD e distinte restano senza nome.
Un nome strutturato della banca vince sempre su quello estratto.

Note:

- **Disponibilità variabile:** quali campi arrivano dipende dalla banca (Fintable lo dichiara per ogni
  conto). Ogni campo può essere `null`; `bank_details` è sempre presente con tutte le chiavi.
  Due esempi visti a dicembre 2026: un conto CaixaBank (via GoCardless) manda nome della controparte,
  causale, codici operazione e, sugli addebiti SDD, mandato e creditor id, ma non l'IBAN della
  controparte; un conto UniCredit (via Enable Banking) manda solo causale, data valuta e riferimento di
  registrazione, con nome e TRN della controparte solo dentro `remittance_information`.
- `end_to_end_id` è `null` anche quando la banca vi mette il nome dello schema SEPA (`CORE`, `B2B`).
- **Movimenti vecchi:** i movimenti salvati prima del rilascio non hanno il payload finché non vengono
  riallineati (`npm run realign:raw`, a cura di Spendo); fino ad allora `bank_details` è tutto `null`
  tranne `direction`. Dopo il riallineamento `updated_at` cambia.
- **Pulizia dei testi prima del salvataggio:** `description`, `counterparty_name`, la causale e gli
  altri testi sono normalizzati: spazi multipli e di riempimento ridotti a uno, spazi strani e caratteri
  di controllo tolti, Unicode NFC. Nella `description` composta da Fintable (`causale -- nome -- nome`)
  vengono tolti i pezzi vuoti o ripetuti e il nome del titolare del conto, quando la banca lo indica;
  il testo della banca non viene riscritto, quindi TRN e causale restano dentro.
  Esempio: `Factura 77 -- ACME COSTRUZIONI SRL -- FORNITORE ALFA SL` → `Factura 77 -- FORNITORE ALFA SL`.
  Il payload originale resta intatto in `raw`.
- **Retrocompatibilità:** nessun campo è stato rimosso o rinominato; i client che ignorano le chiavi
  sconosciute non devono cambiare nulla. Cambia solo il contenuto di `description` e
  `counterparty_name` come descritto sopra (chi cerca sottostringhe deve tollerare spazi singoli al posto
  di quelli multipli). Il CSV ha le stesse colonne.
- **`include=raw`:** aggiunge `raw`, l'oggetto transazione di Fintable così come salvato, con il payload
  della banca in `raw.raw` (forma GoCardless/Berlin Group o Plaid, non normalizzata e soggetta a
  cambiare con il provider). Usarlo per diagnosi o campi non ancora mappati, non come contratto stabile.

**Mapping History sugerito:** salvare `id` Spendo come FK conto; usare `iban` / `name` per UI; `external_account_id` solo per debug (non chiamare Fintable).

---

### 10.5 `GET /v1/accounts/:id`

**Permesso:** `accounts:read`  
Stesso oggetto account di sopra in `{ "data": { ... } }`.

---

### 10.6 `GET /v1/accounts/:id/balances`

**Permesso:** `balances:read`  
Ultimo saldo per ogni `balance_type` (es. `booked`, `available`).

```json
{
  "data": [
    {
      "id": "b1000000-0000-4000-8000-000000000001",
      "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "bank_account_id": "550e8400-e29b-41d4-a716-446655440001",
      "balance_type": "booked",
      "amount": "5240.12",
      "currency": "EUR",
      "as_of": "2026-10-20T17:00:00.000Z",
      "retrieved_at": "2026-10-20T18:45:12.000Z"
    },
    {
      "id": "b1000000-0000-4000-8000-000000000002",
      "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "bank_account_id": "550e8400-e29b-41d4-a716-446655440001",
      "balance_type": "available",
      "amount": "5100.00",
      "currency": "EUR",
      "as_of": "2026-10-20T17:00:00.000Z",
      "retrieved_at": "2026-10-20T18:45:12.000Z"
    }
  ]
}
```

---

### 10.7 `GET /v1/transactions`

**Permesso:** `transactions:read`

**Query:**

| Param | Tipo | Note |
| --- | --- | --- |
| `tenant_id` | UUID | se multi-tenant |
| `account_id` | UUID | filtra per conto |
| `date_from` / `date_to` | string (YYYY-MM-DD) | su `booking_date` |
| `type` | `credit` \| `debit` | amount > 0 / < 0 |
| `status` | string | tipicamente `booked` |
| `min_amount` / `max_amount` | string decimale | confronto numerico |
| `q` | string | ILIKE su description, counterparty_name, counterparty_iban |
| `cursor` | string | paginazione |
| `limit` | int 1–200 | default 50 |
| `format` | `json` \| `csv` | `csv` → body CSV, max 5000 |
| `include` | `raw` | aggiunge a ogni movimento `raw` (payload salvato da Fintable, vedi sotto); ignorato con `format=csv` |

**Risposta JSON:**

```json
{
  "data": [
    {
      "id": "c2000000-0000-4000-8000-000000000010",
      "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "bank_account_id": "550e8400-e29b-41d4-a716-446655440001",
      "external_transaction_id": "tx_fintable_998877",
      "booking_date": "2026-10-18",
      "value_date": "2026-10-18",
      "amount": "-145.90",
      "currency": "EUR",
      "description": "Bonifico fornitore Alfa SpA",
      "counterparty_name": "Alfa SpA",
      "counterparty_iban": "IT12A0306909606100000123456",
      "status": "booked",
      "bank_details": {
        "direction": "debit",
        "counterparty_name_source": "structured",
        "counterparty_bic": "BCITITMMXXX",
        "ultimate_counterparty_name": null,
        "remittance_information": "Saldo fattura 2026/118",
        "remittance_information_structured": null,
        "end_to_end_id": "E2E-20261018-0001",
        "mandate_id": null,
        "creditor_id": null,
        "bank_transaction_code": "PMNT-ICDT-ESCT",
        "proprietary_bank_transaction_code": null,
        "purpose_code": "SUPP",
        "merchant_category_code": null,
        "provider_transaction_id": "2026101800012345",
        "entry_reference": null,
        "additional_information": null,
        "remittance_purpose": null,
        "transaction_reference": null,
        "invoice_references": []
      },
      "created_at": "2026-10-18T22:10:00.000Z",
      "updated_at": "2026-10-18T22:10:00.000Z"
    },
    {
      "id": "c2000000-0000-4000-8000-000000000011",
      "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "bank_account_id": "550e8400-e29b-41d4-a716-446655440001",
      "external_transaction_id": "tx_fintable_998878",
      "booking_date": "2026-10-19",
      "value_date": "2026-10-19",
      "amount": "2500.00",
      "currency": "EUR",
      "description": "Incasso fattura 2026/0412",
      "counterparty_name": "Cliente Beta Srl",
      "counterparty_iban": null,
      "status": "booked",
      "bank_details": {
        "direction": "credit",
        "counterparty_name_source": "remittance",
        "counterparty_bic": null,
        "ultimate_counterparty_name": null,
        "remittance_information": null,
        "remittance_information_structured": null,
        "end_to_end_id": null,
        "mandate_id": null,
        "creditor_id": null,
        "bank_transaction_code": null,
        "proprietary_bank_transaction_code": null,
        "purpose_code": null,
        "merchant_category_code": null,
        "provider_transaction_id": null,
        "entry_reference": null,
        "additional_information": null,
        "remittance_purpose": "Incasso fattura 2026/0412",
        "transaction_reference": "1091000000000002",
        "invoice_references": ["2026/0412"]
      },
      "created_at": "2026-10-19T08:05:00.000Z",
      "updated_at": "2026-10-19T08:05:00.000Z"
    }
  ],
  "pagination": {
    "next_cursor": "eyJjcmVhdGVkQXQiOiIyMDI2LTEwLTE4VDIyOjEwOjAwLjAwMFoiLCJpZCI6ImMyMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAxMCJ9",
    "has_more": true
  }
}
```

**Mapping History sugerito:**

| Campo Spendo | Uso dominio History |
| --- | --- |
| `id` | PK / idempotency chiave primaria |
| `external_transaction_id` | dedup verso provider (opzionale) |
| `bank_account_id` | FK conto |
| `amount` + `currency` | importo movimento (stringa) |
| `booking_date` | data contabile |
| `description` / `counterparty_*` | matching fatture / regole |
| `counterparty_iban` | riconoscimento certo del fornitore/cliente (se la banca lo manda) |
| `bank_details.remittance_information` / `end_to_end_id` | numero fattura, riferimento del bonifico |
| `status` | stato movimento |

---

### 10.8 `GET /v1/transactions/export`

**Permesso:** `transactions:read`  
Stessi filtri di lista (senza cursor utile). Risposta: `text/csv; charset=utf-8`, fino a 5000 righe.

**Colonne CSV:**  
`id,tenant_id,bank_account_id,booking_date,value_date,amount,currency,description,counterparty_name,counterparty_iban,status`

Alternativa: `GET /v1/transactions?format=csv` (stesso CSV).

---

### 10.9 `GET /v1/transactions/:id`

**Permesso:** `transactions:read`  
Singolo oggetto transazione in `{ "data": { ... } }` (stesso shape della lista). Accetta `?include=raw`.

---

### 10.10 `GET /v1/summary`

**Permesso:** `balances:read`

**Query:** `tenant_id?`, `date_from?`, `date_to?` (periodo sui movimenti per inflow/outflow).

```json
{
  "data": {
    "accounts": [
      {
        "account_id": "550e8400-e29b-41d4-a716-446655440001",
        "account_name": "Conto corrente operativo",
        "currency": "EUR",
        "booked": "5240.12",
        "available": "5100.00",
        "as_of": "2026-10-20T17:00:00.000Z"
      }
    ],
    "aggregates": {
      "balances_by_currency": { "EUR": "5240.12" },
      "inflows_by_currency": { "EUR": "12500.00" },
      "outflows_by_currency": { "EUR": "7310.45" }
    },
    "transaction_count": 128,
    "period": {
      "date_from": "2026-10-01",
      "date_to": "2026-10-20"
    },
    "last_update_at": "2026-10-20T18:45:00.000Z"
  }
}
```

---

### 10.11 `GET /v1/cashflow`

**Permesso:** `balances:read`

**Query:** `tenant_id?`, `date_from?`, `date_to?`, `granularity` = `day` \| `week` \| `month` (default `month`).

```json
{
  "data": {
    "granularity": "month",
    "period": {
      "date_from": "2026-01-01",
      "date_to": "2026-10-20"
    },
    "by_currency": {
      "EUR": {
        "periods": [
          {
            "period": "2026-09",
            "inflow": "8200.00",
            "outflow": "6100.50",
            "net": "2099.50",
            "count": 42
          },
          {
            "period": "2026-10",
            "inflow": "4300.00",
            "outflow": "1209.95",
            "net": "3090.05",
            "count": 18
          }
        ],
        "totals": {
          "inflow": "12500.00",
          "outflow": "7310.45",
          "net": "5189.55",
          "count": 60
        }
      }
    }
  }
}
```

- `week`: chiave = lunedì ISO (YYYY-MM-DD).
- Valute mai mescolate.

---

### 10.12 `GET /v1/sync/status`

**Permesso:** `accounts:read`  
**Query:** `tenant_id?`

```json
{
  "data": {
    "connections": [
      {
        "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "provider": "fintable",
        "workspace_id": "ws_history_roma3z",
        "status": "active",
        "last_sync_at": "2026-10-20T18:45:00.000Z",
        "last_sync_attempt_at": "2026-10-20T18:45:00.000Z",
        "last_successful_sync_at": "2026-10-20T18:45:00.000Z",
        "last_error": null,
        "data_freshness_at": "2026-10-20T18:45:00.000Z"
      }
    ],
    "recent_jobs": [
      {
        "id": "d3000000-0000-4000-8000-000000000020",
        "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "provider_connection_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        "status": "succeeded",
        "started_at": "2026-10-20T18:44:50.000Z",
        "completed_at": "2026-10-20T18:45:00.000Z",
        "error_message": null,
        "records_processed": 37
      }
    ]
  }
}
```

---

### 10.13 `POST /v1/sync/request`

**Permesso:** `sync:request`  
**Body JSON:**

```json
{
  "tenant_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "provider_connection_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "request_provider_sync": false
}
```

| Campo | Default | Note |
| --- | --- | --- |
| `tenant_id` | risolto se mono-tenant | obbligatorio se multi |
| `provider_connection_id` | tutte le connection active del tenant | UUID opzionale |
| `request_provider_sync` | `false` | se `true`, chiama anche Fintable `POST /sync` (rate limit provider) |

Cooldown 5 minuti per connection se `last_sync_attempt_at` recente → `429`.

**Risposta** (attenzione: campi in **camelCase**, come nel dominio SyncResult):

```json
{
  "data": [
    {
      "connectionId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "tenantId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "jobId": "d3000000-0000-4000-8000-000000000021",
      "status": "succeeded",
      "recordsProcessed": 12
    }
  ]
}
```

`status`: `succeeded` | `failed` | `skipped`. Su failure può comparire `errorMessage`.

---

## 11. Webhook outbound (opzionale)

Le subscription **non** si creano via `/v1`: le gestisce l’operatore su `/admin/api/webhooks` (vedi `docs/webhooks.md`).  
History può ricevere eventi se arfly configura l’URL HTTPS.

**Eventi supportati nel codice** (`WEBHOOK_EVENTS`):

- `transaction.created`
- `transaction.updated`
- `account.balance_updated`
- `account.removed` (conto sparito da Fintable, cancellato con saldi e movimenti)
- `sync.completed`
- `sync.failed`
- `connection.expired`
- `connection.updated` (definito; emissione principale oggi: sync + balance/tx)

**Envelope POST al receiver:**

```json
{
  "id": "evt_ab12cd34ef56",
  "event": "transaction.created",
  "created_at": "2026-10-20T18:45:01.000Z",
  "data": {
    "transaction_id": "c2000000-0000-4000-8000-000000000010",
    "account_id": "550e8400-e29b-41d4-a716-446655440001",
    "external_transaction_id": "tx_fintable_998877",
    "amount": "-145.90",
    "currency": "EUR",
    "booking_date": "2026-10-18"
  }
}
```

**Header:** `X-Spendo-Timestamp`, `X-Spendo-Signature` (HMAC-SHA256 hex di `{timestamp}.{rawBody}`), `X-Spendo-Event`.

**Stato:** delivery worker con retry è presente ma ancora in maturazione; per produzione History si raccomanda **poll** come path primario.

---

## 12. Cosa NON chiamare

| Superficie | Motivo |
| --- | --- |
| `/admin/api/*` | Solo operatori arfly (password + eventuale TOTP / `ADMIN_API_KEY`) |
| Admin UI (`:5173`) | Console interna (MFA in Sicurezza) |
| API Fintable direttamente | PAT restano cifrati in Spendo |
| Endpoint non elencati qui | Non fanno parte del contratto SaaS |

---

## 13. Flusso consigliato per History SaaS

1. **Bootstrap:** `GET /health` → `GET /v1/tenants` → salvare `tenant_id`.
2. **Conti:** `GET /v1/accounts` → mappare IBAN/nome → entità conto History (`spendo_account_id`).
3. **Freshness:** `GET /v1/sync/status` — se `data_freshness_at` è troppo vecchio, opzionale `POST /v1/sync/request` con `request_provider_sync: false` (di solito basta il cron 15′).
4. **Movimenti:** poll incrementale `GET /v1/transactions?date_from=…&cursor=…` (o per `account_id`); upsert su `id` Spendo.
5. **Saldi / KPI:** `GET /v1/accounts/:id/balances` e/o `GET /v1/summary`.
6. **Export batch:** `GET /v1/transactions/export` per riconciliazioni offline.
7. **Webhook** (se attivati da arfly): usare come hint; riconciliare sempre con GET.

Preferire **poll** rispetto a sync on-demand aggressivo (cooldown + rate Fintable).

---

## 14. Cheat sheet (incolla in chat)

```
Spendo Banking Hub — integrazione History
Base: http://localhost:3000  (prod: URL arfly)
Auth: Authorization: Bearer spk_…
Permessi: accounts:read | balances:read | transactions:read | sync:request
Tenant: mono → ometti tenant_id; multi → obbligatorio
Importi: SEMPRE stringhe decimali ("-4.50"), mai number
Paginazione: cursor + limit≤200; has_more / next_cursor
Rate: 120 req/min/key; sync request cooldown 5m

Primi endpoint:
  GET  /health
  GET  /v1/tenants
  GET  /v1/accounts
  GET  /v1/sync/status
  GET  /v1/transactions?limit=50&date_from=YYYY-MM-DD
  GET  /v1/accounts/:id/balances
  GET  /v1/summary
  POST /v1/sync/request   { "request_provider_sync": false }  (opzionale)

Export CSV: GET /v1/transactions/export
Cashflow:   GET /v1/cashflow?granularity=month
NON chiamare: /admin/api/*, Fintable API
Docs: /docs  |  contratto: docs/api-contract-v1.md
```
