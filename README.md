# MyWhoosh2Garmin (GitHub Actions)

Syncs MyWhoosh rides to Garmin Connect once a day, for free, using GitHub Actions. Based on [jdelrue/mywoosh2garmin](https://github.com/jdelrue/mywoosh2garmin), ported to TypeScript.

Each run:

1. Logs in to MyWhoosh and lists rides from the last 10 days
2. Skips any it has already synced
3. Downloads each FIT file and fixes it (below)
4. Uploads it to Garmin Connect

## What it changes in each file

| Change | Why |
|---|---|
| Device set to your fenix 8 (product 4536, your serial) | So Garmin treats the ride as recorded on your watch and counts it towards Training Effect, Training Load, VO2max and Training Status |
| Fills **avg and max** power, heart rate and cadence | MyWhoosh leaves some of these blank |
| Fills **total work** (kJ) and **calories** | Calories are worked out from work: 1 kJ ≈ 1 kcal, the standard cycling rule of thumb |
| Fills the same values for each **lap** | So the laps table in Connect isn't empty |
| Removes temperature | MyWhoosh writes a fake reading on every second |

It **only fills values that are missing or zero**. Anything MyWhoosh already set is left alone. It doesn't add Normalised Power, TSS or Training Effect, because Garmin works those out itself.

## Setup

You need Node 22+ on your own machine, for the one-off Garmin login.

1. **Create a private GitHub repo** and push this folder to it. Use a private repo: GitHub turns off scheduled workflows on public repos after 60 days without commits. A daily run takes about a minute, well within the 2,000 free minutes a month.
2. **Add two repo secrets.** In the repo, go to Settings → Secrets and variables → Actions and add:
   - `MYWHOOSH_EMAIL`
   - `MYWHOOSH_PASSWORD`
3. **Log in to Garmin once** from inside the repo folder:
   ```bash
   npm install
   npm run garmin-login
   ```
   If your Garmin account uses two-factor sign-in, it asks for the code too. If you have the GitHub CLI (`gh`), this saves the `GARMIN_TOKEN` secret for you. Otherwise it prints the value to paste in yourself. Your Garmin password isn't stored anywhere.

   Each daily run refreshes the token and keeps the newest one in the run's saved state, so this is a one-off. If you log in again, the new secret takes over automatically.
4. **Do a dry run first.** Go to Actions → *Sync MyWhoosh to Garmin* → Run workflow and tick **Dry run**. Download the `fit-files` artifact from the run and check the files:
   ```bash
   npm run inspect -- mw_123_original.fit mw_123_fixed.fit
   ```
5. **Run it for real** by running the workflow again without Dry run. After that it runs daily at 9pm UK time.

Your watch's product ID and serial number are set in `.github/workflows/sync.yml`.

## When something goes wrong

- If a run fails, GitHub emails you.
- **"Garmin token refresh failed"** means Garmin no longer accepts the saved login (for example after a long gap between runs, or if you change your Garmin password). Run `npm run garmin-login` again.
- **Two-factor sign-in (MFA)** is supported at login: `npm run garmin-login` asks for your code. Daily runs don't need it.
- MyWhoosh's and Garmin's endpoints are unofficial, so either could change without warning.

## Handy commands

```bash
npm run inspect -- a.fit b.fit   # compare files: device, summary values, record fields
npm run fix -- ride.fit          # fix a file locally → ride_fixed.fit (no upload)
npm test                         # unit tests
```

## Licence

GPLv3, as the original.
