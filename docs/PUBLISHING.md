# Publishing MeshBook to the Chrome Web Store

MeshBook ships both **GitHub Releases** (automated on every `v*` tag) and **keyless Chrome Web Store API v2** publishing using **GCP Workload Identity Federation (OIDC)** — zero exported JSON keys, zero OAuth refresh tokens, and zero GitHub Secrets.

## 1. One-time manual Chrome Web Store upload

Google requires the initial extension listing to be created manually in the Chrome Web Store Developer Dashboard:

1. Run `npm run build && npm run zip` (or download `meshbook-v*.zip` from GitHub Releases).
2. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) and click **New Item**.
3. Upload `meshbook-v*.zip` and fill in the store listing:
   * **Category:** Tools / Developer Tools
   * **Privacy Policy URL:** `https://github.com/navjagpal/meshbook/blob/main/PRIVACY.md`
   * **Store icon & promo tiles:** Upload from `docs/store-assets/` (`store-icon-128x128.png`, `promo-small-440x280.png`, `promo-marquee-1400x560.png`).
   * **Screenshots (`1280×800`):** Upload `docs/store-assets/screenshot-1-peers-1280x800.png`, `screenshot-2-settings-1280x800.png`, and `screenshot-3-diagnostics-1280x800.png`.
   * **Permission justifications:** Copy from the **Permissions** section of `README.md`.
4. Note your **Extension ID** (`CWS_ITEM_ID`, from the item URL) and **Publisher ID** (`CWS_PUBLISHER_ID`, from the Developer Dashboard **Account** page).

## 2. Keyless automated releases via Terraform + Workload Identity Federation

Chrome Web Store **API v2** natively supports Google Cloud Service Accounts (legacy v1.1 was sunset in October 2026). Instead of exporting a static JSON key or user OAuth refresh token, GitHub Actions exchanges a short-lived OIDC JWT for a 10-minute access token scoped strictly to `https://www.googleapis.com/auth/chromewebstore`.

### Provision GCP identity (Terraform)
Create a dedicated GCP project (no billing required) with:
* APIs enabled: `chromewebstore.googleapis.com`, `iam.googleapis.com`, `iamcredentials.googleapis.com`, `sts.googleapis.com`
* A Service Account (`cws-publisher@<project>.iam.gserviceaccount.com`) with **zero GCP project IAM roles**
* A Workload Identity Pool & GitHub OIDC Provider with a strict `attribute_condition` requiring:
  * `assertion.repository == '<owner>/<repo>'`
  * `assertion.ref_type == 'tag' && assertion.ref.startsWith('refs/tags/v')`
  * `assertion.environment == 'chrome-web-store'`
  * `assertion.job_workflow_ref == '<owner>/<repo>/.github/workflows/release.yml@' + assertion.ref`
* `roles/iam.workloadIdentityUser` bound on the Service Account for the repository principalSet.

### Two one-time UI steps
1. **Link the Service Account in CWS:** In the Chrome Web Store Developer Dashboard → **Account** → **Service Account**, add your `cws-publisher@<project>.iam.gserviceaccount.com` email.
2. **Configure GitHub Environment & Variables (no Secrets needed):**
   * Create GitHub Environment **`chrome-web-store`** (`Settings → Environments`), restrict deployment branches/tags to **`v*`**, optionally add yourself as a required reviewer, and add these Environment Variables:
     * `CWS_WIF_PROVIDER` — full WIF provider resource name (`projects/<num>/locations/global/workloadIdentityPools/.../providers/...`)
     * `CWS_SERVICE_ACCOUNT` — `cws-publisher@<project>.iam.gserviceaccount.com`
     * `CWS_PUBLISHER_ID` — Publisher ID from CWS Dashboard → Account
     * `CWS_ITEM_ID` — Extension ID from your CWS listing URL
   * Under `Settings → Secrets and variables → Actions → Variables` (Repository Variables), set:
     * `CWS_ENABLED` = `true`

### Release flow
Bump `version` in `package.json` and `extension/manifest.json`, commit, and tag:

```bash
git tag -a v0.2.2 -m "MeshBook v0.2.2"
git push origin main v0.2.2
```

GitHub Actions (`.github/workflows/release.yml`) will automatically:
1. Typecheck, run Node + Go unit tests, build `tailscale.wasm` + `dist/`, run the V8 WASM smoke test, and package `meshbook-v0.2.2.zip`.
2. Publish the GitHub Release with the ZIP attached.
3. Exchange its OIDC JWT for a 10-minute CWS access token, upload the ZIP via **Chrome Web Store API v2** (`:upload`), poll `:fetchStatus` until `SUCCEEDED`, and submit `:publish`.
