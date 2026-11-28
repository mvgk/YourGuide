# Opsætning af YourGuide

Status og næste skridt for mail, kalender, DNS og hosting. Ingen hemmeligheder i git:
nøgler ligger i 1Password-boksen **YourGuide** og som miljøvariabler i Claude-miljøet.

## Status (28.11.2026)

- **App:** <https://app.yourguide.dk> (Cloudflare Pages-projekt `yourguide`, også `yourguide-9m6.pages.dev`), CNAME `app`
  hos Simply.com. Testet live: login med kode, kalender "Ture", indbakke-scan, arkiv i Drive.
- **Database:** Cloudflare D1 `yourguide` i Vesteuropa (id `5561a35f-fe7d-4c52-b7f3-58397a917e43`).
- **Cron:** worker `yourguide-cron` (ingen offentlig URL) kalder `/api/cron` hvert kvarter med `CRON_KEY`.
- **Hemmeligheder i Pages:** `SESSION_SECRET`, `CRON_KEY` (tilfældige, kun i Cloudflare), `GOOGLE_SA_JSON`.
  Mangler: `NUMINA_API_KEY`, `ANTHROPIC_API_KEY`.
- **Domæne:** yourguide.dk hos Simply.com (registrar og DNS). MX/SPF/DKIM/DMARC til Google, CNAME `app` til Pages.
- **Google Workspace:** `eva@yourguide.dk` og `markus@yourguide.dk`, begge superadministratorer uden totrinsbekræftelse endnu.
- **Google Cloud:** organisation `yourguide.dk` (514292708168), projekt `yourguide-516110`; nøglepolitikken er kun slået fra
  for projektet. Domain-wide delegation verificeret.
- **Cloudflare-adgang:** element "Cloudflare API – Claude agent" (tag `claude:CLOUDFLARE`) i boksen YourGuide.
  Det er samme token som Sommerhus og har adgang til hele kontoen (Pages, Workers, D1).
- **Mangler:** Numina-konto og API-nøgle, Claude API-nøgle til automatisk læsning af forespørgsler,
  totrinsbekræftelse, Eva som almindelig bruger i stedet for superadministrator.

## Adgang for Claude (1Password)

Claude-miljøet har kun én miljøvariabel, `OP_SERVICE_ACCOUNT_TOKEN`: en 1Password service account med
**læseadgang** til boksen **YourGuide**. Alle andre nøgler hentes derfra med `op`, så de aldrig ligger i
git eller i miljøet.

| Element i boksen | Type og felter | Tag |
| --- | --- | --- |
| Simply.com API | API Credential: `username` = kontonummer (fx `S123456`), `credential` = API-nøgle | `yourguide:SIMPLY` |
| Google service account yourguide-app | API Credential: `credential` = hele JSON-nøglen | `yourguide:GOOGLE_SA` |
| Cloudflare API – Claude agent | API Credential: `credential` = token (konto `c9830657b475cc09bd2fd21cecf2eab3`) | `claude:CLOUDFLARE` |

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

1. Numina: konto (eller sandbox), API-nøgle → `wrangler pages secret put NUMINA_API_KEY`, vælg salgskonto under Opsætning.
2. Claude API-nøgle → `ANTHROPIC_API_KEY`, så forespørgsler i indbakken oprettes som ture automatisk.
3. Totrinsbekræftelse på begge konti; Eva til almindelig bruger.
4. Før drift: skær domain-wide delegation ned til `https://mail.google.com/` (eller `gmail.modify` + `gmail.send`),
   `calendar` og `drive.file`, og slå nøglepolitikken til igen, når nøglen er roteret.
