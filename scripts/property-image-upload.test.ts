import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import type { VercelResponse } from '@vercel/node';
import { getPayloadFromClientToken } from '@vercel/blob/client';
import mongoose from 'mongoose';
import handler from '../api/[...route].js';
import { MAX_IMAGE_BYTES, MAX_PROPERTY_IMAGES } from '../src/lib/propertyImageUpload.js';
import { getImageFileError, uploadPropertyImage } from '../src/lib/uploadPropertyImage.js';

test('upload authorization and gallery writes enforce staff permissions and photo limits', async (t) => {
  const uid = '000000000000000000000001';
  const propertyId = '000000000000000000000002';
  const uri = 'mongodb://localhost/not-connected';
  const asset = '89a3816a-7e24-43ea-b24e-1fc056b4b424';
  const requestPath = `property-images/${propertyId}/${asset}.jpg`;
  const readWriteToken = 'vercel_blob_rw_test_synthetic';
  const env = { MONGODB_URI: process.env.MONGODB_URI, BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN };
  process.env.MONGODB_URI = uri;
  process.env.BLOB_READ_WRITE_TOKEN = readWriteToken;
  const readyState = mongoose.connection.readyState;
  Reflect.set(mongoose.connection, 'readyState', 1);
  t.after(() => {
    Reflect.set(mongoose.connection, 'readyState', readyState);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let role = 'agent';
  let status = 'active';
  let exists = true;
  t.mock.method(mongoose.model('User'), 'findById', () => ({
    select: () => ({ lean: async () => ({ role, status, tokenVersion: 0 }) }),
  }));
  t.mock.method(mongoose.model('Property'), 'exists', async () => exists);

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

  const authorize = (pathname = requestPath, signed = true) => request('POST', '/api/upload', {
    type: 'blob.generate-client-token', payload: { pathname, multipart: true },
  }, signed);

  assert.equal((await authorize(requestPath, false)).statusCode, 401);
  role = 'user';
  assert.equal((await authorize()).statusCode, 403);
  role = 'agent';
  status = 'suspended';
  assert.equal((await authorize()).statusCode, 401);
  status = 'active';
  assert.equal((await authorize(requestPath.replace('.jpg', '.svg'))).statusCode, 400);
  exists = false;
  assert.equal((await authorize()).statusCode, 404);
  assert.equal((await authorize(`property-images/new/${asset}.png`)).statusCode, 200);
  exists = true;

  const logError = t.mock.method(console, 'error', () => {});
  process.env.BLOB_READ_WRITE_TOKEN = ' ';
  assert.deepEqual(await authorize(), {
    statusCode: 503, data: { error: 'Photo uploads are unavailable. Try again later.' },
  });
  assert.deepEqual(logError.mock.calls[0].arguments, ['[Blob upload] BLOB_READ_WRITE_TOKEN is not configured.']);
  process.env.BLOB_READ_WRITE_TOKEN = readWriteToken;

  delete process.env.MONGODB_URI;
  Reflect.set(mongoose.connection, 'readyState', 0);
  assert.deepEqual(await authorize(), { statusCode: 503, data: { error: 'Database unavailable.' } });
  assert.deepEqual(logError.mock.calls[1].arguments, ['[Blob upload] MongoDB unavailable:', 'MONGODB_URI is not configured']);
  process.env.MONGODB_URI = uri;
  Reflect.set(mongoose.connection, 'readyState', 1);
  logError.mock.restore();

  const authorized = await authorize();
  assert.equal(authorized.statusCode, 200);
  assert.ok(authorized.data && typeof authorized.data === 'object' && 'clientToken' in authorized.data);
  assert.equal(typeof authorized.data.clientToken, 'string');
  const payload = getPayloadFromClientToken(String(authorized.data.clientToken));
  assert.equal(payload.pathname, requestPath);
  assert.deepEqual(payload.allowedContentTypes, ['image/jpeg']);
  assert.equal(payload.maximumSizeInBytes, MAX_IMAGE_BYTES);
  assert.equal(payload.allowOverwrite, false);
  assert.ok(!JSON.stringify(authorized.data).includes(readWriteToken));

  const legacy = '/images/property_westlands_apartment_1794311302942.jpg';
  const photo = {
    publicId: `blob:${requestPath}`, secureUrl: `https://test.public.blob.vercel-storage.com/${requestPath}`,
    bytes: 6_000_000, originalFilename: 'large.jpg', sourceHash: 'a'.repeat(64),
  };
  const update = t.mock.method(mongoose.model('Property'), 'findByIdAndUpdate', async (_id: string, _body: unknown) => ({ _id: propertyId }));
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, { images: [legacy, photo, photo] })).statusCode, 400);
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, {
    images: [photo, { ...photo, publicId: 'blob:other', secureUrl: 'https://test.public.blob.vercel-storage.com/other.jpg' }],
  })).statusCode, 400);
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, {
    images: Array.from({ length: MAX_PROPERTY_IMAGES + 1 }, () => legacy),
  })).statusCode, 400);
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, {
    $push: { images: photo },
  })).statusCode, 400);
  assert.equal(update.mock.callCount(), 0);
  assert.equal((await request('PATCH', `/api/properties/${propertyId}`, { images: [legacy, photo] })).statusCode, 200);
  assert.deepEqual(update.mock.calls[0].arguments[1], { images: [legacy, photo] });
});

test('browser accepts large images and iPhone files without a MIME type, but rejects unsupported or oversized files', () => {
  const bytes = new Uint8Array(MAX_IMAGE_BYTES + 1);
  assert.equal(getImageFileError(new File([bytes.subarray(0, 6_000_000)], 'large.jpg', { type: 'image/jpeg' })), undefined);
  assert.equal(getImageFileError(new File([bytes.subarray(0, 32)], 'IMG_0123.HEIC')), undefined);
  assert.match(getImageFileError(new File([bytes], 'too-large.png', { type: 'image/png' })) ?? '', /25MB/);
  assert.match(getImageFileError(new File(['text'], 'fake.jpg', { type: 'text/plain' })) ?? '', /not a supported/);
});

test('browser includes its session in token requests and distinguishes sign-in errors from service outages', async (t) => {
  const id = '89a3816a-7e24-43ea-b24e-1fc056b4b424';
  const file = new File([new Uint8Array(6_000_000)], 'large.jpg', { type: 'image/jpeg' });
  let status = 401;
  let error = 'Authentication required.';
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/upload');
    assert.equal(init.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(String(init.body)), {
      type: 'blob.generate-client-token',
      payload: { pathname: `property-images/new/${id}.jpg`, multipart: true },
    });
    return Response.json({ error }, { status });
  });
  const upload = () => uploadPropertyImage(file, id, undefined, () => {});

  await assert.rejects(upload, /Sign in again/);
  status = 403;
  await assert.rejects(upload, /Only admins and agents/);
  status = 503;
  error = 'Photo uploads are unavailable. Try again later.';
  await assert.rejects(upload, { message: error });
  assert.equal(fetchMock.mock.callCount(), 3);
});

test('browser sends photo bytes directly to Blob after receiving a scoped token', async (t) => {
  const id = '89a3816a-7e24-43ea-b24e-1fc056b4b424';
  const pathname = `property-images/new/${id}.jpg`;
  const url = `https://test.public.blob.vercel-storage.com/${pathname}`;
  const clientToken = 'vercel_blob_client_test_synthetic';
  const file = new File(['photo'], 'small.jpg', { type: 'image/jpeg' });
  const transfers: { destination: URL; method?: string; authorization: string | null; body: string }[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    if (input === '/api/upload') {
      assert.deepEqual(JSON.parse(String(init.body)).payload, { pathname, multipart: false });
      return Response.json({ clientToken });
    }
    transfers.push({
      destination: new URL(input),
      method: init.method,
      authorization: new Headers(init.headers).get('Authorization'),
      body: await new Response(init.body).text(),
    });
    return Response.json({ pathname, url });
  });

  const photo = await uploadPropertyImage(file, id, undefined, () => {});
  assert.equal(photo.secureUrl, url);
  assert.equal(photo.publicId, `blob:${pathname}`);
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].destination.origin, 'https://vercel.com');
  assert.equal(transfers[0].destination.searchParams.get('pathname'), pathname);
  assert.equal(transfers[0].method, 'PUT');
  assert.equal(transfers[0].authorization, `Bearer ${clientToken}`);
  assert.equal(transfers[0].body, 'photo');
});
