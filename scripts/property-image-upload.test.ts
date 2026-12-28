import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import type { VercelResponse } from '@vercel/node';
import { v2 as cloudinary } from 'cloudinary';
import mongoose from 'mongoose';
import handler from '../api/[...route].js';
import { DEFAULT_MAX_IMAGE_BYTES, MAX_PROPERTY_IMAGES, MEBIBYTE } from '../src/lib/propertyImageUpload.js';
import { fetchPhotoUploadLimit, getImageFileError, uploadPropertyImage } from '../src/lib/uploadPropertyImage.js';

test('authenticated upload flow checks real metadata and transfers and retries large photos through mocked Cloudinary', async (t) => {
  const uid = '000000000000000000000001';
  const uploadId = '89a3816a-7e24-43ea-b24e-1fc056b4b424';
  const propertyId = '000000000000000000000002';
  const uri = 'mongodb://localhost/not-connected';
  const env = {
    MONGODB_URI: process.env.MONGODB_URI,
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
    PROPERTY_IMAGE_MAX_MB: process.env.PROPERTY_IMAGE_MAX_MB,
  };
  process.env.MONGODB_URI = uri;
  process.env.CLOUDINARY_CLOUD_NAME = 'testcloud';
  process.env.CLOUDINARY_API_KEY = 'testkey';
  process.env.CLOUDINARY_API_SECRET = 'testsecret';
  delete process.env.PROPERTY_IMAGE_MAX_MB;

  const readyState = mongoose.connection.readyState;
  Reflect.set(mongoose.connection, 'readyState', 1);
  t.after(() => {
    Reflect.set(mongoose.connection, 'readyState', readyState);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key as string];
      else process.env[key as string] = value;
    }
  });

  let role = 'agent';
  let status = 'active';
  t.mock.method(mongoose.model('User'), 'findById', () => ({
    select: () => ({ lean: async () => ({ role, status, tokenVersion: 0 }) }),
  }));

  const sessionData = Buffer.from(JSON.stringify({ uid, tokenVersion: 0, expiresAt: Date.now() + 60_000 })).toString('base64url');
  const key = createHash('sha256').update(`ph-admin-session:${uri}`).digest('hex');
  const signature = createHmac('sha256', key).update(sessionData).digest('base64url');
  const cookie = `ph_admin_session=${sessionData}.${signature}`;

  async function request(method: string, url: string, body: object, signed = true) {
    let statusCode = 0;
    let data: unknown;
    const req = Object.assign(new IncomingMessage(new Socket()), {
      method, url, body, query: {}, cookies: {}, headers: signed ? { cookie } : {},
    });
    const res: VercelResponse = Object.assign(new ServerResponse<IncomingMessage>(req), {
      status(code: number): VercelResponse { statusCode = code; return res; },
      json(result: unknown): VercelResponse { data = result; return res; },
      send() { throw new Error('Unexpected send'); },
      redirect() { throw new Error('Unexpected redirect'); },
    });
    await handler(req, res);
    return { statusCode, data };
  }

  const authorize = (folder = `property-images/${propertyId}`, signed = true, bytes = 50 * MEBIBYTE, format = 'jpg') =>
    request('POST', '/api/upload', { folder, uploadId, bytes, format }, signed);

  // Unauthenticated
  assert.equal((await authorize(`property-images/${propertyId}`, false)).statusCode, 401);

  // Wrong role
  role = 'user';
  assert.equal((await authorize()).statusCode, 403);
  role = 'agent';

  // Suspended account
  status = 'suspended';
  assert.equal((await authorize()).statusCode, 401);
  status = 'active';

  // Valid request — should return a Cloudinary signature
  const authorized = await authorize();
  assert.equal(authorized.statusCode, 200);
  assert.ok(authorized.data && typeof authorized.data === 'object');
  const d = authorized.data as any;
  assert.equal(typeof d.signature, 'string');
  assert.equal(typeof d.params.timestamp, 'number');
  assert.equal(d.cloudName, 'testcloud');
  assert.equal(d.apiKey, 'testkey');
  assert.equal(d.params.folder, `property-images/${propertyId}`);
  assert.equal(d.params.overwrite, 'false');
  assert.equal(d.signature, cloudinary.utils.api_sign_request(d.params, 'testsecret'));
  // API secret must never be returned to the browser
  assert.ok(!JSON.stringify(authorized.data).includes('testsecret'));

  // 'new' folder is also valid
  const newFolder = await authorize('property-images/new');
  assert.equal(newFolder.statusCode, 200);
  assert.equal((newFolder.data as any).params.folder, 'property-images/new');
  assert.equal((await authorize('property-images/new', true, DEFAULT_MAX_IMAGE_BYTES + 1)).statusCode, 413);
  assert.equal((await authorize('property-images/new', true, MEBIBYTE, 'pdf')).statusCode, 415);
  process.env.PROPERTY_IMAGE_MAX_MB = '50';
  assert.deepEqual((await request('GET', '/api/upload', {})).data, { maxBytes: 50 * MEBIBYTE });
  assert.equal((await authorize('property-images/new', true, 50 * MEBIBYTE + 1)).statusCode, 413);
  delete process.env.PROPERTY_IMAGE_MAX_MB;

  const destination = { folder: 'property-images/new', uploadId };
  const assetId = `${destination.folder}/${uid}-${uploadId}`;
  let actualSize = DEFAULT_MAX_IMAGE_BYTES + 1;
  let actualFormat = 'jpg';
  t.mock.method(cloudinary.api, 'resource', async (publicId: string) => {
    assert.equal(publicId, assetId);
    return {
      public_id: publicId, secure_url: `https://res.cloudinary.com/testcloud/image/upload/${publicId}.jpg`,
      resource_type: 'image', format: actualFormat, bytes: actualSize,
    };
  });
  const destroy = t.mock.method(cloudinary.uploader, 'destroy', async () => ({ result: 'ok' }));
  assert.equal((await request('POST', '/api/upload/complete', destination)).statusCode, 413);
  actualSize = 10 * MEBIBYTE;
  actualFormat = 'pdf';
  assert.equal((await request('POST', '/api/upload/complete', destination)).statusCode, 415);
  assert.equal(destroy.mock.callCount(), 2);
  assert.equal(destroy.mock.calls[0].arguments[0], assetId);
  actualFormat = 'jpg';

  // Missing Cloudinary config
  const logError = t.mock.method(console, 'error', () => {});
  delete process.env.CLOUDINARY_API_SECRET;
  assert.deepEqual(await authorize(), {
    statusCode: 503, data: { error: 'Photo uploads are unavailable. Try again later.' },
  });
  logError.mock.restore();
  process.env.CLOUDINARY_API_SECRET = 'testsecret';

  // Gallery validation still works
  const legacy = '/images/property_westlands_apartment_1794311302942.jpg';
  const update = t.mock.method(mongoose.model('Property'), 'findByIdAndUpdate', async () => ({ _id: propertyId }));
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, {
    images: Array.from({ length: MAX_PROPERTY_IMAGES + 1 }, () => legacy),
  })).statusCode, 400);
  assert.equal(update.mock.callCount(), 0);
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, { images: [legacy] })).statusCode, 200);

  let finalized = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, 'same-origin');
    assert.ok(url === '/api/upload' || url === '/api/upload/complete');
    if (url.endsWith('/complete')) finalized++;
    const result = await request(init.method ?? 'GET', url, init.body ? JSON.parse(String(init.body)) : {});
    return Response.json(result.data, { status: result.statusCode });
  });
  assert.equal(await fetchPhotoUploadLimit(), DEFAULT_MAX_IMAGE_BYTES);

  let interrupted = false;
  const transfers: Array<{ bytes: number; range?: string; id?: string }> = [];
  let timedOut = false;
  const xhrDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
  class MockXHR {
    upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    ontimeout?: () => void;
    timeout = 0;
    status = 200;
    responseText = '';
    headers = new Map<string, string>();
    open(method: string, url: string) {
      assert.equal(method, 'POST');
      assert.equal(url, 'https://api.cloudinary.com/v1_1/testcloud/image/upload');
    }
    setRequestHeader(key: string, value: string) { this.headers.set(key, value); }
    send(body: FormData) {
      const file = body.get('file');
      assert.ok(file instanceof File);
      assert.equal(body.get('overwrite'), 'false');
      assert.equal(body.get('public_id'), `${uid}-${uploadId}`);
      const range = this.headers.get('Content-Range');
      transfers.push({ bytes: file.size, range, id: this.headers.get('X-Unique-Upload-Id') });
      if (timedOut) {
        this.ontimeout?.();
        return;
      }
      if (interrupted && transfers.length === 2) {
        this.onerror?.();
        return;
      }
      this.responseText = JSON.stringify({ done: !range?.endsWith('/-1') });
      this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
      this.onload?.();
    }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { value: MockXHR, configurable: true });
  t.after(() => {
    if (xhrDescriptor) Object.defineProperty(globalThis, 'XMLHttpRequest', xhrDescriptor);
    else Reflect.deleteProperty(globalThis, 'XMLHttpRequest');
  });

  const block = new Uint8Array(MEBIBYTE);
  const photoFile = (mib: number) => new File(Array(mib).fill(block), 'photo.jpg', { type: 'image/jpeg' });
  // Sequential files in a selection, including the exact default boundary.
  const uploaded = [];
  for (const mib of [6, 32, 50, 100]) {
    transfers.length = 0;
    actualSize = mib * MEBIBYTE;
    const progress: number[] = [];
    const photo = await uploadPropertyImage(photoFile(mib), uploadId, undefined, (p) => progress.push(p));
    assert.equal(photo.publicId, assetId);
    assert.equal(photo.bytes, actualSize);
    uploaded.push(photo);
    assert.equal(transfers.length, Math.ceil(mib / 10));
    let start = 0;
    for (const part of transfers) {
      const end = start + part.bytes;
      assert.equal(part.range, mib <= 10 ? undefined : `bytes ${start}-${end - 1}/${end === actualSize ? actualSize : -1}`);
      assert.equal(part.id, transfers[0].id);
      start = end;
    }
    assert.equal(start, actualSize);
    assert.equal(progress.at(-1), 100);
    assert.ok(progress.slice(0, -1).every((p, index) => p < 100 && (index === 0 || p >= progress[index - 1])));
  }
  assert.equal(finalized, 4);
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, { images: [legacy, uploaded[3]] })).statusCode, 200);

  transfers.length = 0;
  interrupted = true;
  const file = photoFile(32);
  actualSize = file.size;
  await assert.rejects(uploadPropertyImage(file, uploadId, undefined, () => {}), /interrupted/);
  assert.equal(finalized, 4);
  const previousTransfer = transfers[0].id;
  transfers.length = 0;
  interrupted = false;
  await uploadPropertyImage(file, uploadId, undefined, () => {});
  assert.notEqual(transfers[0].id, previousTransfer);
  assert.equal(finalized, 5);
  await assert.rejects(uploadPropertyImage(new File([file, 'x'], 'large.jpg', { type: 'image/jpeg' }), uploadId, undefined, () => {}, file.size), /32 MB photo limit/);
  timedOut = true;
  await assert.rejects(uploadPropertyImage(file, uploadId, undefined, () => {}), /part timed out/);
  assert.equal(finalized, 5);
});

test('browser accepts iPhone files without a MIME type and rejects an unsupported type with a misleading extension', () => {
  assert.equal(getImageFileError(new File(['photo'], 'IMG_0123.HEIC')), undefined);
  assert.match(getImageFileError(new File(['text'], 'fake.jpg', { type: 'text/plain' })) ?? '', /not a supported/);
});

test('browser distinguishes sign-in errors from service outages', async (t) => {
  const id = '89a3816a-7e24-43ea-b24e-1fc056b4b424';
  const file = new File([new Uint8Array(100)], 'photo.jpg', { type: 'image/jpeg' });
  let status = 401;
  let error = 'Authentication required.';

  t.mock.method(globalThis, 'fetch', async () => Response.json({ error }, { status }));

  const upload = () => uploadPropertyImage(file, id, undefined, () => {});
  await assert.rejects(upload, /Sign in again/);

  status = 403;
  error = 'Only admins and agents can upload property photos.';
  await assert.rejects(upload, /Only admins and agents/);

  status = 503;
  error = 'Photo uploads are unavailable. Try again later.';
  await assert.rejects(upload, { message: error });
});
