import { put } from '@vercel/blob/client';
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

async function requestUploadToken(pathname: string, multipart: boolean): Promise<string> {
  const response = await fetch('/api/upload', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'blob.generate-client-token',
      payload: { pathname, multipart },
    }),
  });
  if (response.status === 401) throw new Error('Your session is missing or expired. Sign in again and retry.');
  if (response.status === 403) throw new Error('Only admins and agents can upload property photos.');

  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if ((response.status < 500 || response.status === 503) &&
      data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' && data.error.trim()) {
      throw new Error(data.error);
    }
    throw new Error(`Could not authorize the photo upload (HTTP ${response.status}). Try again later.`);
  }
  if (!data || typeof data !== 'object' || !('clientToken' in data) ||
    typeof data.clientToken !== 'string' || !data.clientToken.startsWith('vercel_blob_client_')) {
    throw new Error('The upload service returned an invalid authorization response. Try again later.');
  }
  return data.clientToken;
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

  const pathname = getPropertyImagePath(propertyId ?? 'new', id, format);
  const multipart = body.size > 4_500_000;
  const token = await requestUploadToken(pathname, multipart);
  const blob = await put(pathname, body, {
    access: 'public',
    contentType: BLOB_IMAGE_TYPES[format],
    token,
    multipart,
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
