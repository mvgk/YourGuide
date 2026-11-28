# YourGuide turregister

Et lille internt værktøj til en guidevirksomhed: hver aftale tastes én gang og bliver derfra til
bekræftelse, kalenderpost og fakturakladde.

- **Ture og kunder:** status fra forespørgsel til betalt, søgning og overblik over omsætning, bookinger og udestående.
- **Bekræftelse:** færdig mailtekst på dansk, engelsk eller tysk efter kundens sprog.
- **Kalender:** et hemmeligt iCal-link, som Outlook, Google og Apple Kalender kan abonnere på.
- **Faktura:** en eller flere ture til samme kunde bliver til én fakturakladde i e-conomic.

Appen bogfører ikke og udsteder ikke fakturaer. Den opretter kun kladder; godkendelse, udsendelse og
bogføring sker i e-conomic, som er det registrerede bogføringssystem.

## Kør lokalt

Kræver Node 22 eller nyere. Der er ingen afhængigheder at installere.

```sh
APP_PASSWORD=vælg-en-lang-kode npm start   # http://localhost:3000
npm test
```

| Variabel | Betydning |
| --- | --- |
| `APP_PASSWORD` | Påkrævet. Adgangskode til appen, mindst 8 tegn. |
| `PORT` | Port, standard 3000. |
| `DATA_DIR` | Mappe til data, standard `./data`. |
| `ECONOMIC_APP_SECRET_TOKEN` | e-conomic app-token (valgfri). |
| `ECONOMIC_AGREEMENT_GRANT_TOKEN` | e-conomic adgangstoken til aftalen (valgfri). |

## Data og backup

Alt ligger i én fil, `DATA_DIR/yourguide.json`. Ved dagens første ændring gemmes en kopi som
`backup-ÅÅÅÅ-MM-DD.json`, og de seneste 30 beholdes. Mappen skal ligge på et drev, der overlever
genstart af serveren, og bør med i en ekstern backup.

## Drift

Appen er én Node-proces og kan køre hvor som helst, hvor der er en fast disk og HTTPS foran
(fx Azure App Service, Fly.io eller en lille VPS). `Dockerfile` følger med; montér et volumen på `/data`.
HTTPS er nødvendigt: adgangskoden og kalenderlinket må ikke sendes ukrypteret.

## e-conomic

1. Opret en app i e-conomics udviklerportal med rollen *Salg* og notér `AppSecretToken`.
2. Åbn appens installationslink, mens du er logget ind i virksomhedens e-conomic-aftale, og notér `AgreementGrantToken`.
3. Sæt de to tokens som miljøvariabler og genstart.
4. Under **Opsætning** vælges den vare og det fakturalayout, kladderne skal bruge.
5. Under **Kunder** hentes kunderne fra e-conomic, så kundenumrene følger med.

Kladden bruger kundens egne betalingsbetingelser, momszone og valuta fra e-conomic. Moms styres altså
af opsætningen i e-conomic, ikke af denne app.

Koblingen er afprøvet mod e-conomics demoaftale, som kun tillader læsning. Oprettelse af kladder er
dækket af tests mod et efterlignet API, men er ikke kørt mod en rigtig aftale endnu.
