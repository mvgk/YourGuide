# YourGuide turregister

Et lille internt værktøj til en guidevirksomhed: hver aftale tastes én gang og bliver derfra til
bekræftelse, kalenderpost og faktura.

- **Ture og kunder:** status fra forespørgsel til betalt, søgning og overblik over omsætning, bookinger og udestående.
- **Bekræftelse:** færdig mailtekst på dansk, engelsk eller tysk efter kundens sprog.
- **Kalender:** et hemmeligt iCal-link, som Outlook, Google og Apple Kalender kan abonnere på.
- **Faktura:** en eller flere ture til samme kunde bogføres og sendes som én faktura via Numina, i kundens valuta.
  Kunder med EAN-nummer får e-faktura (Nemhandel/Peppol), øvrige får PDF på mail.
- **Betalinger:** hver 6. time hentes betalingsstatus fra Numina, som selv matcher bankens indbetalinger.
- **Arkiv:** hver nat hentes en kopi af bogføringen (posteringer, fakturaer som PDF, bilag), som kan downloades som zip.

## Bogføring

Numina er det registrerede digitale bogføringssystem og opfylder bogføringslovens krav (bilag, backup,
e-faktura, bankafstemning, SAF-T). Turregistret bogfører ikke selv; det opretter fakturaerne i Numina via
deres API og læser status tilbage.

En bogført faktura er endelig og kan kun rettes med en kreditnota i Numina. Under **Opsætning** kan
fakturering sættes til "kun kladde", hvis fakturaerne skal godkendes i Numina først.

## Kør lokalt

Kræver Node 22 eller nyere. Der er ingen afhængigheder at installere.

```sh
APP_PASSWORD=vælg-en-lang-kode NUMINA_API_KEY=numi_... npm start   # http://localhost:3000
npm test
```

| Variabel | Betydning |
| --- | --- |
| `APP_PASSWORD` | Påkrævet. Adgangskode til appen, mindst 8 tegn. |
| `PORT` | Port, standard 3000. |
| `DATA_DIR` | Mappe til data, standard `./data`. |
| `NUMINA_API_KEY` | API-nøgle fra Numina (valgfri; uden den kan ture kun markeres som faktureret manuelt). |

## Numina

1. Opret en gratis Numina-konto for virksomheden, forbind banken, og tilmeld e-faktura under Indstillinger → E-faktura.
2. Opret en API-nøgle under Indstillinger → API & apps med disse rettigheder:
   `setup:read`, `contacts:read`, `contacts:write`, `invoices:read`, `invoices:write`, `invoices:book`,
   `journal:read`, `documents:read`.
3. Sæt nøglen som `NUMINA_API_KEY` og genstart.
4. Under **Opsætning** vælges salgskonto, momskode (standard: ingen moms) og eventuelt tekst på fakturaen.
5. Under **Kunder** kan eksisterende kunder hentes fra Numina. Nye kunder oprettes i Numina ved første faktura.

Koblingen er bygget efter Numinas offentlige API-beskrivelse og testet mod et efterlignet API.
Den er ikke kørt mod en rigtig Numina-konto endnu: test første gang med "kun kladde".

## Data og backup

Turregistret ligger i én fil, `DATA_DIR/yourguide.json`. Ved dagens første ændring gemmes en kopi som
`backup-ÅÅÅÅ-MM-DD.json`, og de seneste 30 beholdes.

Arkivet fra Numina ligger i `DATA_DIR/arkiv/`. Det er ikke et lovkrav, når Numina bruges (backupkravet
påhviler det registrerede system), men det sikrer en egen kopi af de 5 års regnskabsmateriale, hvis Numina
lukker eller der skiftes system. Download zip-filen fra **Opsætning** jævnligt og læg den et andet sted,
fx i OneDrive eller iCloud.

## Drift

Appen er én Node-proces og kan køre hvor som helst med en fast disk og HTTPS foran (fx en lille VPS
eller Fly.io). `Dockerfile` følger med; montér et volumen på `/data`. HTTPS er nødvendigt: adgangskoden og
kalenderlinket må ikke sendes ukrypteret.
