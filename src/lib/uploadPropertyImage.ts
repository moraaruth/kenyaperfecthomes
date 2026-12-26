import { upload } from '@vercel/blob/client';
import type { PropertyImage } from '../types';
import { BLOB_IMAGE_ID_PREFIX, BLOB_IMAGE_TYPES, getPropertyImagePath, MAX_IMAGE_BYTES } from './propertyImageUpload';

const SOURCE_TYPE_ALIASES: Readonly<Record<string, string>> = {
  'image/heic': 'heic',
  'image/heic-sequence': 'heic',
  'image/heif': 'heic',
  'image/heif-sequence': 'heic',
  'image/svg+xml': 'svg',
  'image/apng': 'png',
  'image/x-ms-bmp': 'bmp',
  'image/pjpeg': 'jpg',
  'image/jpg': 'jpg',
};

const MAX_SIZE_LABEL = `${MAX_IMAGE_BYTES / 1024 / 1024}MB`;

function getSourceFormat(file: File): string | undefined {
  const type = file.type.toLowerCase();
  if (type && type !== 'application/octet-stream') {
    return Object.entries(BLOB_IMAGE_TYPES).find(([, mime]) => mime === type)?.[0] ?? SOURCE_TYPE_ALIASES[type];
  }
  const extension = file.name.split('.').pop()?.toLowerCase();
  if (extension === 'jpeg') return 'jpg';
  if (extension === 'heif') return 'heic';
  if (extension === 'apng') return 'png';
  if (extension && (extension === 'heic' || extension === 'svg' || Object.hasOwn(BLOB_IMAGE_TYPES, extension))) return extension;
}

export function getImageFileError(file: File): string | undefined {
  if (!file.size) return `"${file.name}" is empty.`;
  if (file.size > MAX_IMAGE_BYTES) return `"${file.name}" exceeds the ${MAX_SIZE_LABEL} photo limit.`;
  if (!getSourceFormat(file)) return `"${file.name}" is not a supported photo format.`;
}

async function rasterizeSvg(file: File): Promise<Blob> {
  // Loading as an image disables scripts; only the rasterized pixels reach public storage.
  const url = URL.createObjectURL(new Blob([file], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('This SVG could not be opened as an image.'));
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 4096 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser could not convert the SVG to PNG.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('This SVG could not be converted to PNG.')), 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function uploadPropertyImage(
  file: File,
  id: string,
  propertyId: string | undefined,
  onProgress: (percentage: number) => void,
): Promise<PropertyImage> {
  const error = getImageFileError(file);
  if (error) throw new Error(error);
  let format = getSourceFormat(file);
  if (!format) throw new Error('Unsupported photo format.');
  let body: Blob = file;

  if (format === 'heic') {
    const { heicTo } = await import('heic-to/csp');
    body = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
    format = 'jpg';
  } else if (format === 'svg') {
    body = await rasterizeSvg(file);
    format = 'png';
  }
  if (body.size > MAX_IMAGE_BYTES) throw new Error(`The converted photo exceeds ${MAX_SIZE_LABEL}. Try a smaller photo.`);

  const blob = await upload(getPropertyImagePath(propertyId ?? 'new', id, format), body, {
    access: 'public',
    contentType: BLOB_IMAGE_TYPES[format],
    handleUploadUrl: '/api/upload',
    multipart: body.size > 4_500_000,
    onUploadProgress: ({ percentage }) => onProgress(percentage),
  });

  return {
    publicId: `${BLOB_IMAGE_ID_PREFIX}${blob.pathname}`,
    secureUrl: blob.url,
    format,
    resourceType: 'image',
    bytes: body.size,
    originalFilename: file.name,
    sortOrder: 0,
    isCover: false,
  };
}
