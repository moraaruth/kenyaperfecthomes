<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio..: https://ai.studio/apps/5842f4f7-0298-4fb1-9cdb-03202847b621

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

### Property image uploads

Select or drop up to 10 photos per batch. Photos upload one at a time, and you
can retry a failed photo without re-uploading the rest.

Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in
`.env` for the local API, then restart `npm run dev`. Keep the API secret
server-side.

If uploads return HTTP 502, check the API terminal for `[Cloudinary upload]`.
On a managed network, ask your network administrator to allow HTTPS to
`api.cloudinary.com` (uploads) and `res.cloudinary.com` (image delivery) and
confirm that Node trusts the network's approved certificate authority if TLS
inspection is used. Do not disable TLS verification. If a photo's original URL
still returns 404 on an allowed connection, check that the asset exists in
Cloudinary or replace it in Edit Property.
