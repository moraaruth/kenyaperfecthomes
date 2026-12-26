import type { PropertyImage } from '../types';
import { MAX_IMAGE_BYTES, SUPPORTED_FORMATS } from './propertyImageUpload';

const MAX_SIZE_LABEL = `${MAX_IMAGE_BYTES / 1024 / 1024}MB`;

function getSourceFormat(file: File): string | undefined {
  const ext = file.name.split('.').pop()?.toLowerCase();
  const type = file.type.toLowerCase();

  // Detect by MIME type first
  if (type === 'image/jpeg' || type === 'image/pjpeg' || type === 'image/jpg') return 'jpg';
  if (type === 'image/png' || type === 'image/apng') return 'png';
  if (type === 'image/webp') return 'webp';
  if (type === 'image/gif') return 'gif';
  if (type === 'image/avif') return 'avif';
  if (type === 'image/bmp' || type === 'image/x-ms-bmp') return 'bmp';
  if (type === 'image/heic' || type === 'image/heic-sequence') return 'heic';
  if (type === 'image/heif' || type === 'image/heif-sequence') return 'heic';

  // Fall back to extension (iPhone files often have no MIME type)
  if (ext && Object.hasOwn(SUPPORTED_FORMATS, ext)) return ext === 'jpeg' ? 'jpg' : ext;
}

export function getImageFileError(file: File): string | undefined {
  if (!file.size) return `"${file.name}" is empty.`;
  if (file.size > MAX_IMAGE_BYTES) return `"${file.name}" exceeds the ${MAX_SIZE_LABEL} photo limit.`;
  if (!getSourceFormat(file)) return `"${file.name}" is not a supported photo format (JPEG, PNG, WebP, HEIC, GIF, AVIF, BMP).`;
}

async function convertHeic(file: File): Promise<Blob> {
  const { heicTo } = await import('heic-to/csp');
  return heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
}

interface CloudinarySignature {
  signature: string;
  timestamp: number;
  cloudName: string;
  apiKey: string;
  folder: string;
}

async function requestUploadSignature(folder: string): Promise<CloudinarySignature> {
  const response = await fetch('/api/upload', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder }),
  });

  if (response.status === 401) throw new Error('Your session is missing or expired. Sign in again and retry.');
  if (response.status === 403) throw new Error('Only admins and agents can upload property photos.');

  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const msg = data && typeof data === 'object' && 'error' in data && typeof (data as any).error === 'string'
      ? (data as any).error
      : `Could not authorize the photo upload (HTTP ${response.status}). Try again later.`;
    throw new Error(msg);
  }

  if (
    !data || typeof data !== 'object' ||
    typeof (data as any).signature !== 'string' ||
    typeof (data as any).timestamp !== 'number' ||
    typeof (data as any).cloudName !== 'string' ||
    typeof (data as any).apiKey !== 'string'
  ) {
    throw new Error('The upload service returned an invalid authorization response. Try again later.');
  }

  return data as CloudinarySignature;
}

export async function uploadPropertyImage(
  file: File,
  _id: string,
  propertyId: string | undefined,
  onProgress: (percentage: number) => void,
): Promise<PropertyImage> {
  const error = getImageFileError(file);
  if (error) throw new Error(error);

  let format = getSourceFormat(file)!;
  let body: Blob = file;

  if (format === 'heic') {
    onProgress(5);
    body = await convertHeic(file);
    format = 'jpg';
  }

  if (body.size > MAX_IMAGE_BYTES) {
    throw new Error(`The converted photo exceeds ${MAX_SIZE_LABEL}. Try a smaller photo.`);
  }

  const folder = propertyId ? `property-images/${propertyId}` : 'property-images/new';
  const sig = await requestUploadSignature(folder);

  // Upload directly to Cloudinary — image bytes never pass through a Vercel function
  return new Promise<PropertyImage>((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', body, file.name);
    formData.append('api_key', sig.apiKey);
    formData.append('timestamp', String(sig.timestamp));
    formData.append('signature', sig.signature);
    formData.append('folder', sig.folder);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `https://api.cloudinary.com/v1_1/${sig.cloudName}/image/upload`);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const result = JSON.parse(xhr.responseText);
          resolve({
            publicId: result.public_id,
            secureUrl: result.secure_url,
            format: result.format || format,
            resourceType: result.resource_type || 'image',
            width: result.width,
            height: result.height,
            bytes: result.bytes,
            originalFilename: file.name,
            sortOrder: 0,
            isCover: false,
          });
        } catch {
          reject(new Error('Cloudinary returned an unexpected response. Try again.'));
        }
      } else {
        let msg = `Upload failed (HTTP ${xhr.status}).`;
        try {
          const err = JSON.parse(xhr.responseText);
          if (err?.error?.message) msg = err.error.message;
        } catch { /* ignore */ }
        reject(new Error(msg));
      }
    };

    xhr.onerror = () => reject(new Error('Network error during upload. Check your connection and try again.'));
    xhr.ontimeout = () => reject(new Error('Upload timed out. Try again on a faster connection.'));
    xhr.timeout = 120_000;

    xhr.send(formData);
  });
}
