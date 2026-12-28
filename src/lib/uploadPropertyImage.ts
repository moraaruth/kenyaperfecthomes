import type { PropertyImage } from '../types';
import { DEFAULT_MAX_IMAGE_BYTES, MEBIBYTE, SUPPORTED_FORMATS } from './propertyImageUpload';

const CHUNK_BYTES = 10 * MEBIBYTE;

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

  if ((!type || type === 'application/octet-stream') && ext && Object.hasOwn(SUPPORTED_FORMATS, ext)) {
    return ext === 'jpeg' ? 'jpg' : ext === 'heif' ? 'heic' : ext;
  }
}

export function getImageFileError(file: File, maxBytes = DEFAULT_MAX_IMAGE_BYTES): string | undefined {
  if (!file.size) return `"${file.name}" is empty.`;
  if (file.size > maxBytes) return `"${file.name}" exceeds the ${maxBytes / MEBIBYTE} MB photo limit.`;
  if (!getSourceFormat(file)) return `"${file.name}" is not a supported photo format (JPEG, PNG, WebP, HEIC, GIF, AVIF, BMP).`;
}

async function convertHeic(file: File): Promise<Blob> {
  const { heicTo } = await import('heic-to/csp');
  return heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
}

async function uploadRequest(path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(25_000);
    response = await fetch(path, {
      credentials: 'same-origin',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (err) {
    if (signal?.aborted) throw new Error('The photo upload was cancelled.');
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new Error('The photo upload service timed out. Retry the upload.');
    }
    throw new Error('Could not reach the photo upload service. Check your connection and retry.');
  }
  if (response.status === 401) throw new Error('Your session is missing or expired. Sign in again and retry.');
  if (response.status === 403) throw new Error('Only admins and agents can upload property photos.');

  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error
      : `Photo upload service failed (HTTP ${response.status}). Try again later.`);
  }
  return data;
}

export async function fetchPhotoUploadLimit(): Promise<number> {
  const data = await uploadRequest('/api/upload');
  if (!data || typeof data !== 'object' || !('maxBytes' in data) ||
      typeof data.maxBytes !== 'number' || !Number.isSafeInteger(data.maxBytes) || data.maxBytes <= 0) {
    throw new Error('The upload service returned an invalid photo limit.');
  }
  return data.maxBytes;
}

async function requestUploadSignature(destination: object, bytes: number, format: string, signal?: AbortSignal) {
  const data = await uploadRequest('/api/upload', { ...destination, bytes, format }, signal);
  if (!data || typeof data !== 'object' ||
      !('signature' in data) || typeof data.signature !== 'string' ||
      !('cloudName' in data) || typeof data.cloudName !== 'string' || !/^[a-z0-9_-]+$/i.test(data.cloudName) ||
      !('apiKey' in data) || typeof data.apiKey !== 'string' ||
      !('params' in data) || !data.params || typeof data.params !== 'object') {
    throw new Error('The upload service returned an invalid authorization response. Try again later.');
  }
  return { signature: data.signature, cloudName: data.cloudName, apiKey: data.apiKey, params: data.params };
}

function sendPhotoPart(
  url: string, formData: FormData, range: string | undefined, transferId: string | undefined,
  onProgress: (fraction: number) => void, signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    if (range && transferId) {
      xhr.setRequestHeader('Content-Range', range);
      xhr.setRequestHeader('X-Unique-Upload-Id', transferId);
    }

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total) onProgress(e.loaded / e.total);
    };

    xhr.onload = () => {
      let result: unknown;
      try { result = JSON.parse(xhr.responseText); } catch { result = null; }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(result);
      } else {
        const error = result && typeof result === 'object' && 'error' in result ? result.error : null;
        reject(new Error(error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
          ? error.message
          : `Cloudinary upload failed (HTTP ${xhr.status}).`));
      }
    };

    xhr.onerror = xhr.onabort = () => reject(new Error('The upload was interrupted. Check your connection and retry.'));
    xhr.ontimeout = () => reject(new Error('An upload part timed out. Retry on a stable connection.'));
    xhr.timeout = 120_000;

    if (signal) {
      const abort = () => xhr.abort();
      signal.addEventListener('abort', abort, { once: true });
      xhr.onloadend = () => signal.removeEventListener('abort', abort);
    }
    xhr.send(formData);
  });
}

export async function uploadPropertyImage(
  file: File,
  uploadId: string,
  propertyId: string | undefined,
  onProgress: (percentage: number) => void,
  maxBytes = DEFAULT_MAX_IMAGE_BYTES,
  signal?: AbortSignal,
): Promise<PropertyImage> {
  const error = getImageFileError(file, maxBytes);
  if (error) throw new Error(error);

  let format = getSourceFormat(file)!;
  let body: Blob = file;
  if (format === 'heic') {
    body = await convertHeic(file);
    format = 'jpg';
  }
  if (body.size > maxBytes) throw new Error(`The converted photo exceeds the ${maxBytes / MEBIBYTE} MB photo limit.`);

  const folder = `property-images/${propertyId ?? 'new'}`;
  const destination = { folder, uploadId };
  const sig = await requestUploadSignature(destination, body.size, format, signal);
  const url = `https://api.cloudinary.com/v1_1/${sig.cloudName}/image/upload`;
  const transferId = body.size > CHUNK_BYTES ? crypto.randomUUID() : undefined;
  const filename = body === file ? file.name : `${file.name.replace(/\.[^.]+$/, '')}.jpg`;

  for (let start = 0; start < body.size; start += CHUNK_BYTES) {
    const end = Math.min(start + CHUNK_BYTES, body.size);
    const last = end === body.size;
    const part = transferId ? body.slice(start, end, body.type) : body;
    const form = new FormData();
    form.append('file', part, filename);
    form.append('api_key', sig.apiKey);
    form.append('signature', sig.signature);
    for (const [key, value] of Object.entries(sig.params)) form.append(key, String(value));

    // Match Cloudinary's SDK: only the final range declares the total.
    const range = transferId ? `bytes ${start}-${end - 1}/${last ? body.size : -1}` : undefined;
    const result = await sendPhotoPart(url, form, range, transferId, (fraction) => {
      onProgress(Math.min(99, Math.floor(((start + part.size * fraction) / body.size) * 100)));
    }, signal);
    if (result && typeof result === 'object' && 'existing' in result && result.existing === true) break;
    if (!last && (!result || typeof result !== 'object' || !('done' in result) || result.done !== false)) {
      throw new Error('Cloudinary did not acknowledge the upload part. Retry the photo.');
    }
  }

  const data = await uploadRequest('/api/upload/complete', destination, signal);
  if (!data || typeof data !== 'object' || !('publicId' in data) || typeof data.publicId !== 'string' ||
      !('secureUrl' in data) || typeof data.secureUrl !== 'string' ||
      !('format' in data) || typeof data.format !== 'string' || !('bytes' in data) || typeof data.bytes !== 'number') {
    throw new Error('The upload service returned an invalid photo verification response. Retry the photo.');
  }
  onProgress(100);
  return {
    publicId: data.publicId, secureUrl: data.secureUrl, format: data.format, resourceType: 'image', bytes: data.bytes,
    width: 'width' in data && typeof data.width === 'number' ? data.width : undefined,
    height: 'height' in data && typeof data.height === 'number' ? data.height : undefined,
    originalFilename: file.name, sortOrder: 0, isCover: false,
  };
}
