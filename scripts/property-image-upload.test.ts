import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import type { VercelResponse } from '@vercel/node';
import mongoose from 'mongoose';
import handler from '../api/[...route].js';
import { MAX_IMAGE_BYTES, MAX_PROPERTY_IMAGES } from '../src/lib/propertyImageUpload.js';
import { getImageFileError, uploadPropertyImage } from '../src/lib/uploadPropertyImage.js';

test('upload authorization enforces staff permissions and returns a Cloudinary signature', async (t) => {
  const uid = '000000000000000000000001';
  const propertyId = '000000000000000000000002';
  const uri = 'mongodb://localhost/not-connected';
  const env = {
    MONGODB_URI: process.env.MONGODB_URI,
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  };
  process.env.MONGODB_URI = uri;
  process.env.CLOUDINARY_CLOUD_NAME = 'testcloud';
  process.env.CLOUDINARY_API_KEY = 'testkey';
  process.env.CLOUDINARY_API_SECRET = 'testsecret';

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

  const authorize = (folder = `property-images/${propertyId}`, signed = true) =>
    request('POST', '/api/upload', { folder }, signed);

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
  assert.equal(typeof d.timestamp, 'number');
  assert.equal(d.cloudName, 'testcloud');
  assert.equal(d.apiKey, 'testkey');
  assert.equal(d.folder, `property-images/${propertyId}`);
  // API secret must never be returned to the browser
  assert.ok(!JSON.stringify(authorized.data).includes('testsecret'));

  // 'new' folder is also valid
  const newFolder = await authorize('property-images/new');
  assert.equal(newFolder.statusCode, 200);
  assert.equal((newFolder.data as any).folder, 'property-images/new');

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
});

test('browser accepts large images and iPhone files without a MIME type, but rejects unsupported or oversized files', () => {
  const bytes = new Uint8Array(MAX_IMAGE_BYTES + 1);
  assert.equal(getImageFileError(new File([bytes.subarray(0, 6_000_000)], 'large.jpg', { type: 'image/jpeg' })), undefined);
  assert.equal(getImageFileError(new File([bytes.subarray(0, 32)], 'IMG_0123.HEIC')), undefined);
  assert.match(getImageFileError(new File([bytes], 'too-large.png', { type: 'image/png' })) ?? '', /25MB/);
  assert.match(getImageFileError(new File(['text'], 'fake.jpg', { type: 'text/plain' })) ?? '', /not a supported/);
});

test('browser requests a Cloudinary signature and uploads directly to Cloudinary', async (t) => {
  const id = '89a3816a-7e24-43ea-b24e-1fc056b4b424';
  const file = new File([new Uint8Array(6_000_000)], 'large.jpg', { type: 'image/jpeg' });
  const cloudinaryUrl = 'https://res.cloudinary.com/testcloud/image/upload/v1/property-images/new/large.jpg';

  let tokenRequestCount = 0;
  let uploadRequestCount = 0;

  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/upload') {
      tokenRequestCount++;
      assert.equal(init.credentials, 'same-origin');
      const body = JSON.parse(String(init.body));
      assert.ok(body.folder.startsWith('property-images/'));
      return Response.json({
        signature: 'testsig',
        timestamp: Math.floor(Date.now() / 1000),
        cloudName: 'testcloud',
        apiKey: 'testkey',
        folder: body.folder,
      });
    }
    // Cloudinary upload endpoint
    assert.ok(url.includes('api.cloudinary.com'));
    uploadRequestCount++;
    return Response.json({
      public_id: 'property-images/new/large',
      secure_url: cloudinaryUrl,
      format: 'jpg',
      resource_type: 'image',
      bytes: 6_000_000,
    });
  });

  // XHR is used for progress; mock it
  const origXHR = globalThis.XMLHttpRequest;
  (globalThis as any).XMLHttpRequest = class MockXHR {
    upload = { onprogress: null as any };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    timeout = 0;
    status = 200;
    responseText = JSON.stringify({
      public_id: 'property-images/new/large',
      secure_url: cloudinaryUrl,
      format: 'jpg',
      resource_type: 'image',
      bytes: 6_000_000,
    });
    open(_method: string, _url: string) {}
    send(_body: any) {
      uploadRequestCount++;
      // Simulate progress
      if (this.upload.onprogress) {
        this.upload.onprogress({ lengthComputable: true, loaded: 3_000_000, total: 6_000_000 } as any);
        this.upload.onprogress({ lengthComputable: true, loaded: 6_000_000, total: 6_000_000 } as any);
      }
      setTimeout(() => this.onload?.(), 0);
    }
  };

  t.after(() => {
    (globalThis as any).XMLHttpRequest = origXHR;
    fetchMock.mock.restore();
  });

  const progressValues: number[] = [];
  const photo = await uploadPropertyImage(file, id, undefined, (p) => progressValues.push(p));

  assert.equal(photo.secureUrl, cloudinaryUrl);
  assert.equal(photo.publicId, 'property-images/new/large');
  assert.equal(tokenRequestCount, 1);
  assert.equal(uploadRequestCount, 1);
  assert.ok(progressValues.length > 0);
  // API secret must never appear in any request
  assert.ok(!JSON.stringify(progressValues).includes('testsecret'));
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
