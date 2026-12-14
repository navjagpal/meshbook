# Publishing MeshBook to the Chrome Web Store

MeshBook ships both **GitHub Releases** (automated on every `v*` tag) and optional **Chrome Web Store (CWS)** automated publishing.

## 1. One-time manual Chrome Web Store upload

Google requires the initial extension listing to be uploaded manually through the Chrome Web Store Developer Dashboard:

1. Run `npm run build && npm run zip` (or download `meshbook-v*.zip` from GitHub Releases).
2. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) and click **New Item**.
3. Upload `meshbook-v*.zip` and fill in the store listing:
   * **Category:** Productivity / Developer Tools
   * **Privacy Policy URL:** `https://github.com/navjagpal/meshbook/blob/main/PRIVACY.md`
   * **Store icon & promo tiles:** Upload from `docs/store-assets/` (`store-icon-128x128.png`, `promo-small-440x280.png`, `promo-marquee-1400x560.png`).
   * **Screenshots (`1280×800`):** Upload `docs/store-assets/screenshot-1-peers-1280x800.png`, `screenshot-2-settings-1280x800.png`, and `screenshot-3-diagnostics-1280x800.png`.
   * **Permission justifications:** Copy directly from the **Permissions** section of `README.md`.
4. Note the generated **Extension ID** once the draft item is created.

## 2. Automating future releases via GitHub Actions (and optional Terraform)

After the first upload, every tagged release (`git tag v0.2.1 && git push --tags`) can upload and publish automatically via `.github/workflows/release.yml`.

### Google Cloud setup (can be managed with Terraform)
1. Enable the Chrome Web Store API (`chromewebstore.googleapis.com`) in a GCP project (e.g., via `google_project_service` in Terraform).
2. Create an OAuth 2.0 Client ID (Desktop/Web) in Google Cloud Console and obtain a refresh token for the `https://www.googleapis.com/auth/chromewebstore` scope.
3. Configure these GitHub Repository Secrets (also manageable via Terraform's `github_actions_secret`):
   * `CWS_EXTENSION_ID`
   * `CWS_CLIENT_ID`
   * `CWS_CLIENT_SECRET`
   * `CWS_REFRESH_TOKEN`
4. Set GitHub Repository Variable `CWS_ENABLED` to `true` (`Settings → Secrets and variables → Actions → Variables`).

Once `CWS_ENABLED=true` is set, pushing any `v*` tag will:
1. Build and verify `meshbook-v*.zip`
2. Publish a GitHub Release with the ZIP attached
3. Automatically upload the ZIP to the Chrome Web Store API and submit it for review/publishing
