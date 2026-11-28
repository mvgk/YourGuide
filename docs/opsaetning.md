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

## Adgang for Claude (1Password)

Claude-miljøet har kun én miljøvariabel, `OP_SERVICE_ACCOUNT_TOKEN`: en 1Password service account med
**læseadgang** til boksen **YourGuide**. Alle andre nøgler hentes derfra med `op`, så de aldrig ligger i
git eller i miljøet.

| Element i boksen | Type og felter | Tag |
| --- | --- | --- |
| Simply.com API | API Credential: `username` = kontonummer (fx `S123456`), `credential` = API-nøgle | `yourguide:SIMPLY` |
| Google service account yourguide-app | API Credential: `credential` = hele JSON-nøglen | `yourguide:GOOGLE_SA` |

Service account'en optræder som `eva@yourguide.dk` i Admin SDK (ikke hemmeligt).

`op` er ikke installeret i containeren og hentes ved behov:

```bash
curl -sSLo /tmp/op.zip https://cache.agilebits.com/dist/1P/op2/pkg/v2.42.0/op_linux_amd64_v2.42.0.zip
unzip -o -q /tmp/op.zip op -d /usr/local/bin && op --version
op item list --vault YourGuide
```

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
