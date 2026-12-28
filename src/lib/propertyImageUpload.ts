export const MAX_PROPERTY_IMAGES = 50;
export const MEBIBYTE = 1024 * 1024;
export const DEFAULT_MAX_IMAGE_BYTES = 100 * MEBIBYTE;
export const MAX_FILES_PER_BATCH = 10;

export function getMaxImageBytes(config: string | undefined): number {
  if (!config) return DEFAULT_MAX_IMAGE_BYTES;
  const bytes = Number(config) * MEBIBYTE;
  if (!/^[1-9]\d*$/.test(config) || !Number.isSafeInteger(bytes)) {
    throw new Error('PROPERTY_IMAGE_MAX_MB must be a positive whole number.');
  }
  return bytes;
}

export const CLOUDINARY_IMAGE_FORMATS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp'] as const;

export const SUPPORTED_FORMATS: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
};

export function getPropertyImagesError(images: unknown): string | undefined {
  if (images === undefined) return;
  if (!Array.isArray(images)) return 'Photos must be provided as a list.';
  if (images.length > MAX_PROPERTY_IMAGES) return `Maximum ${MAX_PROPERTY_IMAGES} photos allowed.`;

  const urls = new Set<string>();
  const publicIds = new Set<string>();
  for (const image of images) {
    const url = typeof image === 'string' ? image : image?.secureUrl;
    const id = image?.publicId;
    if (typeof url === 'string' && url) {
      if (urls.has(url)) return 'Remove duplicate uploaded photos before saving.';
      urls.add(url);
    }
    if (typeof id === 'string' && id) {
      if (publicIds.has(id)) return 'Remove duplicate uploaded photos before saving.';
      publicIds.add(id);
    }
  }
}
