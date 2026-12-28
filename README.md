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

Active admins and agents can select up to 10 photos per batch, 50 per listing,
and 100 MiB per photo by default. Set the server-side `PROPERTY_IMAGE_MAX_MB`
to a positive whole number (MiB) in Vercel for each environment or in `.env`
for local development. Redeploy or restart the local API after changing it.
Your Cloudinary product environment must allow images of that size; check its
image upload limit (not its video/raw limit) and image dimension/pixel limits.
The app setting cannot override Cloudinary limits.

JPEG, PNG, WebP, GIF, AVIF and BMP upload as-is; HEIC/HEIF is converted to JPEG
in the browser. The browser sends file metadata to `/api/upload` for a signed
request and uploads directly to Cloudinary, in sequential 10 MiB parts for
larger photos. Vercel's 4.5 MB request limit and the local API proxy don't
apply to these file bytes. Keep the existing `CLOUDINARY_*` variables set;
no hosting changes or new storage service are needed.

After transfer, `/api/upload/complete` checks the stored image's type and
byte size using Cloudinary's Admin API. This uses one resource lookup per
verification and is subject to the Cloudinary account's Admin API rate limit.
Rejected completed assets are deleted. Interrupted transfers are never added
to the listing; retry starts a new Cloudinary transfer for the same asset ID
with overwrite disabled. Partial chunks are managed by Cloudinary; the app
doesn't hold them or have a provider cancellation endpoint. A completed
photo is added to the form only after verification; save the listing to keep
it in MongoDB. Existing image URLs and deletion behavior are unchanged.

If an upload reports an expired or missing session (`401`), sign in again on
the same site and retry. A permissions error (`403`) means the signed-in account
needs the admin or agent role. Service outages (`503`) are not sign-in errors.

For a `503` from `/api/upload`, check the response body and the Vercel function
logs for `[Cloudinary upload]`. A `502` from `/api/upload/complete` means the
app couldn't verify the stored asset or clean up a rejected upload; check
the Cloudinary credentials, Admin API quota and logged asset ID.
