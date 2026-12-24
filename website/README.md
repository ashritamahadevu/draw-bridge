# DrawBridge website

The public site for DrawBridge: homepage, product, demo, pricing, downloads, team, waitlist, and waitlist privacy.

Live at **https://drawbrdge.com**

## What's here

| Path | What it is |
| --- | --- |
| `index.html` | Homepage: night sky, email signup, and the scroll story for how it works. |
| `product.html` | What gets checked, how deep a check goes, and what is saved. |
| `demo.html` | The silent VS Code recording. |
| `pricing.html` | Free and Premium. Both point at the waitlist. |
| `download.html` | Early-access note. Download buttons appear only when `releases.json` has a URL. |
| `team.html` | Photo roster with Tech, Design, and Product filters. |
| `waitlist.html` | Email, optional role, and optional school. |
| `privacy.html` | What the waitlist stores. |
| `releases.json` | The latest desktop and extension versions, plus download URLs. `null` means that file is not published yet. |
| `assets/` | Sprites, portraits, the bridge scene, the demo recording, Inter, and the social preview image. |
| `assets/styles.css` | Layout, type, and motion. |
| `assets/interactions.js` | Scroll story, motion toggle, demo dialog, team filters, and waitlist submit. |
| `assets/intro.js`, `assets/intro.css` | The homepage intro, once per visit. Add `?intro` to replay it. Beat times and the bridge's position in the artwork are at the top of the script. |
| `api/waitlist.js` | Vercel serverless function for the waitlist. `POST` saves a signup, `GET` returns the count. |
| `api/misgrade.js` | Vercel serverless function for misgrade reports. `POST` saves a disputed grade from the extension. |

Plain HTML, CSS, and JS. No build step. The pages use a near-black ground, charcoal panels, and the mint, sage, and fern palette.

## Waitlist storage

Signups are saved in an Upstash for Redis database connected through the Vercel Marketplace. Vercel provides `KV_REST_API_URL` and `KV_REST_API_TOKEN` as environment variables. Never commit them.

- `waitlist:emails` is the set of every email.
- `waitlist:entry:<email>` holds that person's role, school, source and join date.

## Misgrade reports

When a student clicks **My answer was right**, the extension keeps a local copy and posts the same JSON to `https://drawbrdge.com/api/misgrade`. The function stores each report on `misgrade:reports` in the same Redis database as the waitlist, newest first, and keeps the latest 2000. Review those entries and open a GitHub issue when the grade was actually wrong. The endpoint does not list reports over HTTP.

## Run it locally

```bash
cd website
python3 -m http.server 5178
```

The waitlist API only runs on Vercel, or locally with `npx vercel dev`.

## Deploying

The site is a Vercel project. To deploy it from this repo, set the project's **Root Directory** to `website` in Vercel → Settings → Build and Deployment. This folder is listed in `.vscodeignore`, so it is never packaged into the extension.

## DrawBridge Pro

Paid features (interview prep and strictness levels) are unlocked by a signed entitlement token. The Vercel functions in `api/` talk to Stripe and store subscription status in the same Upstash Redis as the waitlist. Set these environment variables on the Vercel project. Do not commit them.

| Name | Purpose |
| --- | --- |
| `STRIPE_SECRET_KEY` | Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for `POST /api/stripe/webhook` |
| `STRIPE_PRICE_ID` | Recurring Pro price |
| `LICENSE_SIGNING_KEY` | Ed25519 PKCS8 PEM that matches `src/license/publicKey.ts`. Newlines may be escaped as `\n`. Generate a pair with `node scripts/generate-license-key.mjs` and put the private key only in Vercel. |
| `RESEND_API_KEY` | Sends the magic sign-in code |
| `LICENSE_FROM_EMAIL` | From address, optional |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Already used by the waitlist |

`POST /api/checkout` starts Stripe Checkout. `POST /api/stripe/webhook` updates the cached subscription. `POST /api/signin` emails a code. `POST /api/token` exchanges a Checkout session id, that code, or a refresh token for a 24-hour entitlement token. `POST /api/portal` opens the Stripe customer portal. The apps verify the token with the public key baked into the build. They do not get a new token on every interview.

## Downloads

`download.html` reads `releases.json`. While `desktop.windows`, `desktop.mac`, and `extension.vsix` are `null`, the page only offers the waitlist. A URL adds that download button and shows the version.

Installers are not stored in this folder. `npm run publish:desktop` from the repository root uploads the Windows installer and the VSIX to a GitHub release, then fills in the URLs here. Commit the updated `releases.json` and push so Vercel shows the new version. A Mac build is produced on a Mac and linked by setting `desktop.mac`.
