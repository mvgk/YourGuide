# Opsætning af YourGuide

Status og næste skridt for mail, kalender, DNS og hosting. Ingen hemmeligheder i git:
nøgler ligger i 1Password-boksen **YourGuide** og som miljøvariabler i Claude-miljøet.

## Status (28.11.2026)

- **Domæne:** yourguide.dk hos Simply.com (registrar og DNS). Kun dette domæne på Simply-kontoen.
- **DNS (verificeret):** MX `1 smtp.google.com`, SPF, DKIM `google._domainkey`, DMARC `p=none` med rapporter til eva@,
  Googles domænebekræftelse.
- **Google Workspace:** brugerne `eva@yourguide.dk` og `markus@yourguide.dk`, begge superadministratorer, ingen med totrinsbekræftelse endnu.
  Mail leveres (testet).
- **Google Cloud:** organisationen `yourguide.dk` (id 514292708168), projekt `yourguide-516110`. Politikken
  `iam.managed.disableServiceAccountKeyCreation` er slået fra for projektet (kun der). Aktiverede API'er bl.a. Admin SDK,
  Gmail, Calendar, Drive, Groups Settings, People.
- **Domain-wide delegation:** sat op og verificeret (Gmail, Admin SDK, Kalender).
- **Mangler:** totrinsbekræftelse, Cloudflare-adgang (model ikke besluttet: GitHub Actions-secret som i Padel eller
  1Password som i Sommerhus), Numina-konto og API-nøgle.

## Adgang for Claude (1Password)

Claude-miljøet har kun én miljøvariabel, `OP_SERVICE_ACCOUNT_TOKEN`: en 1Password service account med
**læseadgang** til boksen **YourGuide**. Alle andre nøgler hentes derfra med `op`, så de aldrig ligger i
git eller i miljøet.

| Element i boksen | Type og felter | Tag |
| --- | --- | --- |
| Simply.com API | API Credential: `username` = kontonummer (fx `S123456`), `credential` = API-nøgle | `yourguide:SIMPLY` |
| Google service account yourguide-app | API Credential: `credential` = hele JSON-nøglen | `yourguide:GOOGLE_SA` |

Service account'en `yourguide-app@yourguide-516110.iam.gserviceaccount.com` (klient-id `108304639591248200491`, projekt `yourguide-516110`) optræder som superadministrator `markus@yourguide.dk` i Admin SDK og som den enkelte bruger i Gmail/Kalender/Drive.

`op` er ikke installeret i containeren og hentes ved behov:

```bash
curl -sSLo /tmp/op.zip https://cache.agilebits.com/dist/1P/op2/pkg/v2.42.0/op_linux_amd64_v2.42.0.zip
unzip -o -q /tmp/op.zip op -d /usr/local/bin && op --version
op item list --vault YourGuide
```

### Domain-wide delegation (Admin-konsollen → Sikkerhed → Adgang og datastyring → API-styring)

**Udviklingsfase: fuld kontrol.** Service account'ens klient-id har disse scopes, mens opsætningen og
appen bygges. Når appen er i drift, skæres listen ned til det, appen bruger (fx `gmail.readonly`,
`calendar`, `drive.file`). Sat op og verificeret 28.11.2026.

```
https://www.googleapis.com/auth/admin.directory.user,https://www.googleapis.com/auth/admin.directory.user.security,https://www.googleapis.com/auth/admin.directory.group,https://www.googleapis.com/auth/admin.directory.orgunit,https://www.googleapis.com/auth/admin.directory.domain,https://www.googleapis.com/auth/admin.directory.rolemanagement,https://www.googleapis.com/auth/admin.reports.audit.readonly,https://www.googleapis.com/auth/apps.groups.settings,https://mail.google.com/,https://www.googleapis.com/auth/gmail.settings.basic,https://www.googleapis.com/auth/gmail.settings.sharing,https://www.googleapis.com/auth/calendar,https://www.googleapis.com/auth/drive,https://www.googleapis.com/auth/contacts
```

## Næste skridt

1. DKIM: Admin-konsollen → Apps → Google Workspace → Gmail → Godkend e-mail → Generér ny post (2048 bit).
   TXT-posten `google._domainkey` lægges hos Simply.com, derefter "Start godkendelse".
2. DMARC: TXT `_dmarc` = `v=DMARC1; p=none; rua=mailto:eva@yourguide.dk`, strammes til `p=quarantine` efter et par uger.
3. Separat superadministrator (fx admin@yourguide.dk), så domænet ikke kun hænger på Evas daglige konto.
4. Appen flyttes til en Cloudflare Worker med D1 på `app.yourguide.dk`, med læsning af indbakke og kalender.
