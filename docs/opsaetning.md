# Opsætning af YourGuide

Status og næste skridt for mail, kalender, DNS og hosting. Ingen hemmeligheder i git:
nøgler ligger i 1Password-boksen **YourGuide** og som miljøvariabler i Claude-miljøet.

## Status (28.11.2026)

- **App:** <https://app.yourguide.dk> (Cloudflare Pages-projekt `yourguide`, også `yourguide-9m6.pages.dev`), CNAME `app`
  hos Simply.com. Testet live: login med kode, kalender "Ture", indbakke-scan, arkiv i Drive.
- **Login:** engangskode på mail eller "Log ind med Google" (OAuth-klient `YourGuide web`, Internal, klient-id i
  `wrangler.toml`; redirect-adresser `https://app.yourguide.dk/`, `https://yourguide-9m6.pages.dev/`, `http://localhost:8788/`).
  Kontaktadresse på samtykkeskærmen er eva@yourguide.dk. markus@yourguide.dk skal over på Cloud Identity Free
  (ingen postkasse) og logger derfor ind med Google.
- **Arkiv:** delt drev "YourGuide regnskab" (id `0AASuK9AEIgzhUk9PVA`, ejet af organisationen; eva@ og markus@ er
  administratorer). Mappen "YourGuide arkiv" har Numina-data (natligt), turregistret og "e-conomic 2018-2026"
  (CSV-eksport af alle regnskabsår, hentet 29.11.2026). Mangler: bilag-PDF'er og salgsfakturaer som PDF fra e-conomic.
- **Database:** Cloudflare D1 `yourguide` i Vesteuropa (id `5561a35f-fe7d-4c52-b7f3-58397a917e43`).
- **Cron:** worker `yourguide-cron` (ingen offentlig URL) kalder `/api/cron` hvert kvarter med `CRON_KEY`.
- **Hemmeligheder i Pages:** `SESSION_SECRET`, `CRON_KEY` (tilfældige, kun i Cloudflare), `GOOGLE_SA_JSON`,
  `NUMINA_API_KEY` (virksomheden "YourGuide sandbox", fuld adgang), `ANTHROPIC_API_KEY`,
  `VAPID_PRIVATE_JWK` (push; findes kun i Cloudflare, den offentlige nøgle står i `wrangler.toml`. Skiftes nøglen,
  skal hver enhed slå notifikationer til igen).
- **Testet live 28.11.:** tysk forespørgsel i indbakken → tur med korrekte felter og kalenderpost; Gmail-kladde i tråden;
  fakturakladde i Numina-sandboxen (salgskonto 1030 "Salg til kunder u/moms", ingen momskode, EUR).
- **Domæne:** yourguide.dk hos Simply.com (registrar og DNS). MX/SPF/DKIM/DMARC til Google, CNAME `app` til Pages.
- **Google Workspace:** `eva@yourguide.dk` og `markus@yourguide.dk`, begge superadministratorer uden totrinsbekræftelse endnu.
- **Google Cloud:** organisation `yourguide.dk` (514292708168), projekt `yourguide-516110`; nøglepolitikken er kun slået fra
  for projektet. Domain-wide delegation verificeret.
- **Cloudflare-adgang:** element "Cloudflare API – Claude agent" (tag `claude:CLOUDFLARE`) i boksen YourGuide.
  Det er samme token som Sommerhus og har adgang til hele kontoen (Pages, Workers, D1).
- **Mangler:** bankkonto i Numina (uden den kan fakturaer ikke bogføres), skift fra sandbox til Evas rigtige
  Numina-virksomhed, totrinsbekræftelse, Eva som almindelig bruger i stedet for superadministrator.

## Adgang for Claude (1Password)

Claude-miljøet har kun én miljøvariabel, `OP_SERVICE_ACCOUNT_TOKEN`: en 1Password service account med
**læseadgang** til boksen **YourGuide**. Alle andre nøgler hentes derfra med `op`, så de aldrig ligger i
git eller i miljøet.

| Element i boksen | Type og felter | Tag |
| --- | --- | --- |
| Simply.com API | API Credential: `username` = kontonummer (fx `S123456`), `credential` = API-nøgle | `yourguide:SIMPLY` |
| Google service account yourguide-app | API Credential: `credential` = hele JSON-nøglen | `yourguide:GOOGLE_SA` |
| Numina API YourGuide | API Credential: `credential` = nøgle (sandbox) | `yourguide:NUMINA` |
| claude yourguide api | API Credential: `credential` = Claude API-nøgle | `yourguide:ANTHROPIC` |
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

1. Numina: bankkonto i sandboxen for at teste bogføring; derefter Evas rigtige virksomhed og ny nøgle.
2. Slet testdata (kunde "Nordreisen Test GmbH", tur NR-2027-114) når Eva har set flowet.
3. Totrinsbekræftelse på begge konti; Eva til almindelig bruger.
4. Før drift: skær domain-wide delegation ned til `https://mail.google.com/` (eller `gmail.modify` + `gmail.send`),
   `calendar` og `drive.file`, og slå nøglepolitikken til igen, når nøglen er roteret.

## Bilag fra telefonen (bygget 29.11.2026)

- **Bilagssiden** `https://app.yourguide.dk/bilag.html` lægges på hjemmeskærmen som sit eget ikon ("Bilag").
  Safari: Del → Føj til hjemmeskærm. Første gang skal der logges ind i ikonet (iPhone giver hvert
  hjemmeskærm-ikon sit eget login), derefter i 180 dage.
- Billeder komprimeres i telefonen (max 2000 px, JPEG), lægges i en kø (IndexedDB) og sendes derfra.
  Uden net venter de, og telefonen prøver igen. Flere sider sættes sammen til ét billede.
- **Serveren** (`src/bilag.js`): upload til Numinas bilagsindbakke (`POST /v1/attachments`, OCR til),
  kopi i Drive-mappen "Bilag" i "YourGuide regnskab", Claude læser leverandør, dato, beløb, valuta,
  konto og evt. tur. ✅ ("papiret må smides ud") vises først, når alle tre dele er lykkedes.
- **Bogføring** (cron hvert kvarter):
  - *Udlæg (betalt privat):* udgiftskonto mod udlægskontoen (Opsætning → Bilag), bogføres med det samme.
  - *Firmakonto:* venter på en bankpost med samme beløb (fremmed valuta: ECB-kurs ±4 %) i op til
    `matchDays` dage. Har Numina en kladde på bankposten, får den konto og bilag og bogføres (afstemt).
    Ellers laves en kladde med bilaget, som afstemmes i Numina (`numina_kladde`).
  - Usikker konto, privat-lignende køb, ikke-kvittering eller ingen bankpost → kladde i appen under
    "Bilag", hvor Eva vælger konto og trykker Bogfør. Notifikation "Bilag der skal tages stilling til".
  - Ingen momskode: virksomheden er momsfritaget (bekræftet: Numina lægger ikke kontoens standardmoms på).
- **Månedsliste** til eva@ den 1. kl. 7+: alle bilag fra måneden med status, som hendes kontrol.
- **Testet live i sandkassen 29.11.:** DSB 84 kr. (venter på bank), café 145,50 udlæg → godkendt og
  bogført som bilag 1 (2750 mod 6860), uskarpt billede → rødt, dublet genkendt, upload via
  kameraknappen i iPhone-emulering. Sandkassens indstillinger: udlæg 6860, bank 5820.
- **Mangler i Evas rigtige Numina:** sæt udlægskonto (mellemregning med indehaver) og tjek, om Numina
  laver kladder på bankposter fra bankforbindelsen. Gør den ikke, ender firmakort-bilag som
  `numina_kladde` til afstemning i Numina, i stedet for at blive bogført helt automatisk.

## Bilagsimport fra mail og Drev (bygget 29.11.2026)

- **Mail:** mærket "Bilag" i Gmail (oprettes automatisk i eva@ og markus@) eller videresendt til
  `eva+bilag@yourguide.dk`. PDF/JPG/PNG-vedhæftninger hentes; billeder under 20 KB (logoer) springes over.
  Mails uden fil får mærket "Bilag/Uden fil" og en notifikation; importerede får "Bilag/Importeret".
- **Drev:** mappen "Bilag til import" i det delte drev. Importerede filer flyttes til "Importeret",
  andre formater (fx HEIC) til "Kunne ikke importeres".
- "privat" eller "udlæg" i emne/filnavn → udlæg. Op til 5 bilag pr. kørsel (cron hvert kvarter) eller
  knappen "Hent bilag nu" under Bilag. Faste id'er pr. kilde, så intet importeres to gange.
- **Mulige dubletter:** samme dato, beløb, valuta og første ord i leverandøren som et gemt bilag → kladde
  "Ligner et bilag, der allerede er gemt". Eva kasserer eller godkender.
- Testet live: mail til eva+bilag@ (Rundetaarn, venter på bank), Cafe Oscar-PDF og museumsfoto fra Drev.

## 2026 genskabt i sandkassen (øvelse 29.11.2026)

- `tools/rebuild-2026.mjs` lægger e-conomics 2026-fakturaer i Numina: 21 kunder (land udledt, hvor
  e-conomic manglede det), 43 fakturaer bogført med oprindelig dato, valuta og e-conomics kurs, og
  kreditnota 493 som kreditnota på 492. Ingen sendes (ingen `delivery`; sandkassen kan heller ikke sende).
- Kontrol: omsætning 2026 i Numina (konto 1030) = 247.135,46 kr. = e-conomics BeloebDKK for 2026.
- e-conomic nr. 456-499 → sandkassens nr. 4-47 (1-3 er gamle testfakturaer).
- Mangler for et fuldt 2026: bankposteringer (betalinger og udgifter) og primosaldi 1.1.2026. Det kommer
  med bankforbindelsen i Evas rigtige Numina; samme script køres der.
