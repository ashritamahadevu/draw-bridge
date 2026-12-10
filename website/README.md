# DrawBridge website

The public landing page for DrawBridge: product overview, how it works, a try-it demo, the team, downloads, and the waitlist.

Live at **https://drawbrdge.com**

## What's here

| Path | What it is |
| --- | --- |
| `index.html` | The whole page: nav, hero, Product, How it works, Demo, About, Download, Waitlist, footer. Plain HTML, CSS and JS, no build step. |
| `releases.json` | The latest desktop and extension versions, plus download URLs. `null` means that file is not published yet. The page loads this file. |
| `assets/` | Logo, goblin sprites, demo reel, social preview image, favicon. |
| `api/waitlist.js` | Vercel serverless function for the waitlist. `POST` saves a signup, `GET` returns the count. |

The styling follows the dashboard and extension: dark charcoal panels, mint labels, the pixel-block score chart and castle-wall dividers.

## Waitlist storage

Signups are saved in an Upstash for Redis database connected through the Vercel Marketplace. Vercel provides `KV_REST_API_URL` and `KV_REST_API_TOKEN` as environment variables. Never commit them.

- `waitlist:emails` is the set of every email.
- `waitlist:entry:<email>` holds that person's role, school, source and join date.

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

The Download section reads `releases.json`. Until a release exists, the desktop version is `0.1.0`, the extension version is `0.0.1`, and the Windows and VSIX buttons say they are not published. macOS stays "coming soon" while `desktop.mac` is null.

Installers are not stored in this folder. `npm run publish:desktop` from the repository root uploads the Windows installer and the VSIX to a GitHub release, then fills in the URLs here. Commit the updated `releases.json` and push so Vercel shows the new version. A Mac build is produced on a Mac and linked by setting `desktop.mac`.
