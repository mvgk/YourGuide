# Opsætning af YourGuide

Status og næste skridt for mail, kalender, DNS og hosting. Ingen hemmeligheder i git:
nøgler ligger i 1Password-boksen **YourGuide** og som miljøvariabler i Claude-miljøet.

## Status (28.11.2026)

- **Domæne:** yourguide.dk er registreret hos Simply.com, og DNS ligger der også (ns1-4.simply.com).
- **Google Workspace:** tilmeldt med eva@yourguide.dk som første konto. Kontoen var midlertidigt spærret af
  Googles misbrugsfilter efter tilmeldingen, men er låst op igen.
- **DNS, sat af Googles tilmelding via Simply.com:**
  - TXT `google-site-verification=0r8YpIaLo9fquqPZP59Q_LLc0D0gHM1TO1tSUdIZgzg`
  - TXT `v=spf1 include:_spf.google.com ~all`
  - MX `1 smtp.google.com`
- **Mangler:** DKIM, DMARC, en separat administratorkonto og en service account til appen.

## Adgang for Claude (miljøvariabler)

| Variabel | Indhold | Bruges til |
| --- | --- | --- |
| `SIMPLY_ACCOUNT` | Simply.com-kontonummer, fx `S123456` | DNS via api.simply.com |
| `SIMPLY_API_KEY` | API-nøgle fra Simply.com | DNS via api.simply.com |
| `GOOGLE_SA_JSON` | Hele JSON-nøglen for service account `yourguide-app` | Workspace Admin SDK, Gmail, Kalender, Drive |
| `GOOGLE_ADMIN_SUBJECT` | `eva@yourguide.dk` (superadministrator, som service account'en optræder som) | Admin SDK |

### Domain-wide delegation (Admin-konsollen → Sikkerhed → Adgang og datastyring → API-styring)

Service account'ens klient-id får disse scopes:

```
https://www.googleapis.com/auth/admin.directory.user,https://www.googleapis.com/auth/admin.directory.group,https://www.googleapis.com/auth/gmail.readonly,https://www.googleapis.com/auth/gmail.compose,https://www.googleapis.com/auth/calendar,https://www.googleapis.com/auth/drive.file
```

## Næste skridt

1. DKIM: Admin-konsollen → Apps → Google Workspace → Gmail → Godkend e-mail → Generér ny post (2048 bit).
   TXT-posten `google._domainkey` lægges hos Simply.com, derefter "Start godkendelse".
2. DMARC: TXT `_dmarc` = `v=DMARC1; p=none; rua=mailto:eva@yourguide.dk`, strammes til `p=quarantine` efter et par uger.
3. Separat superadministrator (fx admin@yourguide.dk), så domænet ikke kun hænger på Evas daglige konto.
4. Appen flyttes til en Cloudflare Worker med D1 på `app.yourguide.dk`, med læsning af indbakke og kalender.
