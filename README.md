# YourGuide turregister

Internt værktøj til en guidevirksomhed på <https://app.yourguide.dk>: hver aftale tastes (eller opdages) én gang
og bliver derfra til kalenderpost, bekræftelse og faktura.

- **Indbakke:** eva@yourguide.dk scannes hvert kvarter. Med en Claude API-nøgle bliver booking-forespørgsler til
  ture med status *forespørgsel* (kunde, dato, tid, antal, sprog, reference). Uden nøgle lægges nye mails på listen
  "Mails at se på", hvor en tur kan oprettes med ét tryk.
- **Kalender:** alle ture spejles til kalenderen "Ture" i Evas Google Kalender. Ved oprettelse advares der om andre ture
  samme dag og om optaget tid i hendes kalender. Et hemmeligt iCal-link findes også.
- **Bekræftelse:** mailtekst på dansk, engelsk eller tysk, lagt som kladde i Gmail i samme tråd som forespørgslen.
- **Faktura og betaling:** ture faktureres i Numina (registreret bogføringssystem) i kundens valuta, som mail-PDF
  eller e-faktura (EAN). Betalingsstatus hentes fra Numina hver 6. time.
- **Arkiv:** hver nat lægges posteringer, fakturaer, bilag og turregistret i mappen "YourGuide arkiv" i Evas Drive.
- **Login:** engangskode på mail til adresserne i `ALLOWED_EMAILS`.

## Opbygning

| Del | Sted |
| --- | --- |
| Brugerflade (statisk) | `site/` |
| API (Cloudflare Pages Functions) | `functions/` → `src/app.js` |
| Database (Cloudflare D1, Vesteuropa) | `migrations/`, `src/db.js` |
| Google Workspace (Gmail, Kalender, Drive) | `src/google.js`, service account med domain-wide delegation |
| Numina | `src/numina.js` |
| Indbakke og Claude-udtræk | `src/inbox.js` |
| Baggrundsjob | `workers/cron/` kalder `POST /api/cron` hvert kvarter |

Opsætning, adgange og status: [docs/opsaetning.md](docs/opsaetning.md).

## Udvikling

Kræver Node 22.

```sh
npm install
npm test                                            # tests med SQLite som D1 og efterlignede API'er
npx wrangler d1 migrations apply yourguide --local
npx wrangler pages dev                              # http://localhost:8788, login-kode skrives i konsollen
```

Lokale hemmeligheder ligger i `.dev.vars` (ikke i git): mindst `SESSION_SECRET` og `CRON_KEY`.

## Deploy

```sh
export CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=…
npx wrangler d1 migrations apply yourguide --remote   # kun ved nye migrations
npx wrangler pages deploy --project-name yourguide --branch main
(cd workers/cron && npx wrangler deploy)               # kun ved ændringer i cron-workeren
```

Hemmeligheder i Pages-projektet (`wrangler pages secret put NAVN --project-name yourguide`):
`SESSION_SECRET`, `CRON_KEY`, `GOOGLE_SA_JSON`, `NUMINA_API_KEY` og valgfrit `ANTHROPIC_API_KEY`.
Cron-workeren har samme `CRON_KEY`.
