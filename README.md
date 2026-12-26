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

Connect a **public** Vercel Blob store to the project with its read-write token
enabled for Production and any Preview/Development environments that need
uploads. Keep `BLOB_READ_WRITE_TOKEN` server-side; for `npm run dev`, put it in
`.env` and restart the API. Use Node.js 22 or newer. Vercel installs dependencies
with `npm ci` using `package-lock.json`.

Active admins and agents can select up to 10 photos per batch, 50 per listing,
and 25 MB per photo. JPEG, PNG, WebP, GIF, AVIF and BMP upload as-is; HEIC/HEIF
is converted to JPEG and SVG to PNG in the browser for public delivery. The
browser sends a JSON token request to `/api/upload`, then sends the image bytes
directly to Blob. Failed photos can be retried independently. Add or save the
property to persist the uploaded photo URLs and metadata in MongoDB.

Existing Cloudinary, local and legacy image URLs are unchanged. Keep the
`CLOUDINARY_*` settings if legacy Cloudinary asset deletion is in use.
Removing a Blob photo from a gallery removes its listing reference when saved,
not the underlying file. Unpublished or unreferenced Blob files can be
reviewed in the Blob dashboard; confirm they are not referenced before deletion.
If authorization fails, check the API logs for `[Blob upload]` and verify
the store connection and token in the relevant environment.
