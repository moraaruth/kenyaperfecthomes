export const MAX_PROPERTY_IMAGES = 50;
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const BLOB_IMAGE_ID_PREFIX = 'blob:';

export const BLOB_IMAGE_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

export function getPropertyImagePath(scope: string, id: string, format: string): string {
  return `property-images/${scope}/${id}.${format}`;
}

export function getPropertyImageUploadScope(pathname: unknown) {
  if (typeof pathname !== 'string' || pathname.length > 100) return null;
  const match = /^property-images\/(new|[a-f0-9]{24})\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.([a-z]+)$/.exec(pathname);
  if (!match || match[0] !== pathname || !Object.hasOwn(BLOB_IMAGE_TYPES, match[2])) return null;
  return { scope: match[1], contentType: BLOB_IMAGE_TYPES[match[2]] };
}

export function getPropertyImagesError(images: unknown): string | undefined {
  if (images === undefined) return;
  if (!Array.isArray(images)) return 'Photos must be provided as a list.';
  if (images.length > MAX_PROPERTY_IMAGES) return `Maximum ${MAX_PROPERTY_IMAGES} photos allowed.`;

  const ids = new Set<string>();
  const sourceHashes = new Set<string>();
  const urls = new Map<string, boolean>();
  for (const image of images) {
    const url = typeof image === 'string' ? image : image?.secureUrl;
    const id = image?.publicId;
    const hash = image?.sourceHash;
    if (typeof url !== 'string') continue;
    const blobId = typeof id === 'string' && id.startsWith(BLOB_IMAGE_ID_PREFIX) ? id : undefined;
    const isBlob = Boolean(blobId) || /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/property-images\//i.test(url);
    if ((isBlob && ((blobId && ids.has(blobId)) || urls.has(url) || sourceHashes.has(hash))) || urls.get(url) === true) {
      return 'Remove duplicate uploaded photos before saving.';
    }
    if (isBlob) {
      if (blobId) ids.add(blobId);
      if (typeof hash === 'string' && hash) sourceHashes.add(hash);
    }
    urls.set(url, isBlob);
  }
}
