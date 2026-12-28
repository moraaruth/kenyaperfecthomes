import type { VercelRequest, VercelResponse } from '@vercel/node';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { CLOUDINARY_IMAGE_FORMATS, getMaxImageBytes, getPropertyImagesError, MEBIBYTE } from '../src/lib/propertyImageUpload.js';

const PASSWORDLESS_ADMIN_EMAILS = new Set(['mnjosiah@gmail.com', 'iammoraaruth@gmail.com']);
const isPasswordlessAdminEmail = (email: string) => PASSWORDLESS_ADMIN_EMAILS.has(email.trim().toLowerCase());

interface ImageAssetRef { publicId: string; resourceType: string; }

function getImageAssetRefs(images: unknown[] = []): ImageAssetRef[] {
  const seen = new Set<string>();
  const refs: ImageAssetRef[] = [];
  for (const image of images) {
    if (!image || typeof image !== 'object') continue;
    const { publicId, resourceType } = image as { publicId?: unknown; resourceType?: unknown };
    if (typeof publicId !== 'string' || !publicId) continue;
    const type = typeof resourceType === 'string' && resourceType ? resourceType : 'image';
    const key = `${type}:${publicId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ publicId, resourceType: type });
  }
  return refs;
}

async function destroyImageAssets(
  refs: ImageAssetRef[],
  destroy: (ref: ImageAssetRef) => Promise<{ result?: string }>
): Promise<string[]> {
  const failed: string[] = [];
  for (const ref of refs) {
    try {
      const r = await destroy(ref);
      if (r.result !== 'ok' && r.result !== 'not found') failed.push(ref.publicId);
    } catch { failed.push(ref.publicId); }
  }
  return failed;
}

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k.trim()] = decodeURIComponent(v.join('='));
  }
  return out;
}

// ─── MongoDB connection cache ────────────────────────────────────────────────

let _conn: Promise<typeof mongoose> | null = null;

async function connectDB() {
  if (mongoose.connection.readyState === 1) return;
  const uri = process.env.MONGODB_URI;
  if (!uri) return;
  if (!_conn) {
    _conn = mongoose.connect(uri, { bufferCommands: false, serverSelectionTimeoutMS: 8000 }).catch((e) => {
      _conn = null;
      throw e;
    });
  }
  await _conn;
}

// ─── Models ──────────────────────────────────────────────────────────────────

const UserSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ['admin', 'agent', 'user'], default: 'user' },
    status: { type: String, enum: ['active', 'suspended', 'disabled'], default: 'active' },
    tokenVersion: { type: Number, default: 0 },
    lastLogin: { type: Date },
    resetTokenHash: { type: String, select: false },
    resetTokenExpiresAt: { type: Date, select: false },
    resetRequestedAt: { type: Date },
  },
  { timestamps: true }
);

const PropertySchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true },
    description: { type: String, required: true },
    propertyType: { type: String, required: true },
    listingType: { type: String, required: true },
    price: { type: Number, required: true },
    rates: { weekly: Number, sale: Number, monthly: Number, daily: Number },
    currency: { type: String, default: 'KSh' },
    location: {
      street: String,
      city: { type: String, required: true },
      neighborhood: { type: String, required: true },
      county: String,
    },
    bedrooms: { type: Number, required: true },
    bathrooms: { type: Number, required: true },
    squareFeet: { type: Number, required: true },
    images: [mongoose.Schema.Types.Mixed],
    amenities: [String],
    featured: { type: Boolean, default: false },
    status: { type: String, default: 'Available' },
    seller: { name: String, email: String, phone: String },
  },
  { timestamps: true }
);

const BookingSchema = new mongoose.Schema(
  {
    firstName: String, lastName: String, email: String, contact: String,
    preferredDate: { month: String, day: String, year: String },
    location: String, houseType: String,
    propertyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Property' },
    status: { type: String, default: 'Pending' },
  },
  { timestamps: true }
);

const InquirySchema = new mongoose.Schema(
  { firstName: String, lastName: String, email: String, comments: String, phone: String },
  { timestamps: true }
);

const User = (mongoose.models.User as mongoose.Model<any>) ||
  mongoose.model('User', UserSchema, 'users');
const Property = (mongoose.models.Property as mongoose.Model<any>) ||
  mongoose.model('Property', PropertySchema, 'properties');
const Booking = (mongoose.models.Booking as mongoose.Model<any>) ||
  mongoose.model('Booking', BookingSchema, 'bookings');
const Inquiry = (mongoose.models.Inquiry as mongoose.Model<any>) ||
  mongoose.model('Inquiry', InquirySchema, 'inquiries');

// ─── Session tokens ───────────────────────────────────────────────────────────

const normalizeEmail = (e: string) => (e || '').trim().toLowerCase();

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const loginFailures = new Map<string, { count: number; resetAt: number }>();
const failureKeys = (ip: string, email: string) => [`ip:${ip}`, `email:${email}`];

function isLoginBlocked(ip: string, email: string): boolean {
  const now = Date.now();
  return failureKeys(ip, email).some((k) => {
    const e = loginFailures.get(k);
    return !!e && e.resetAt > now && e.count >= LOGIN_MAX_FAILURES;
  });
}

function recordLoginFailure(ip: string, email: string) {
  const now = Date.now();
  for (const k of failureKeys(ip, email)) {
    const e = loginFailures.get(k);
    if (!e || e.resetAt <= now) loginFailures.set(k, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    else e.count += 1;
  }
}

function clearLoginFailures(ip: string, email: string) {
  for (const k of failureKeys(ip, email)) loginFailures.delete(k);
}

const SESSION_COOKIE = 'ph_admin_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

let _secret: string | undefined;
const secret = (): string => {
  if (process.env.MONGODB_URI) {
    return crypto.createHash('sha256').update(`ph-admin-session:${process.env.MONGODB_URI}`).digest('hex');
  }
  if (!_secret) _secret = crypto.randomBytes(32).toString('hex');
  return _secret;
};

function signToken(payload: object): string {
  const key = secret();
  const data = Buffer.from(JSON.stringify({ ...payload, issuedAt: Date.now(), expiresAt: Date.now() + SESSION_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token: string | undefined): any | null {
  if (!token) return null;
  const key = secret();
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac('sha256', key).update(data).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (Date.now() > p.expiresAt) return null;
    return p;
  } catch { return null; }
}

async function resolveSession(token: string | undefined): Promise<any | null> {
  const p = verifyToken(token);
  if (!p?.uid) return null;
  if (!mongoose.isValidObjectId(p.uid)) return null;
  try {
    const u = await User.findById(p.uid).select('email name role status tokenVersion').lean();
    if (!u || u.status !== 'active' || u.tokenVersion !== p.tokenVersion) return null;
    return { ...p, email: u.email, name: u.name, role: u.role, tokenVersion: u.tokenVersion };
  } catch { return null; }
}

function getToken(req: VercelRequest): string | undefined {
  const cookies = parseCookies(req.headers.cookie || '');
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  return undefined;
}

function setCookie(res: VercelResponse, token: string) {
  const isProd = process.env.NODE_ENV === 'production';
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${SESSION_MS / 1000}; SameSite=Lax${isProd ? '; Secure' : ''}`
  );
}

function clearCookie(res: VercelResponse) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}

// ─── Validation helpers ───────────────────────────────────────────────────────

const validateEmail = (e: unknown) =>
  typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()) ? null : 'Please enter a valid email address.';
const validateName = (n: unknown) =>
  typeof n === 'string' && n.trim().length >= 2 ? null : 'Please enter a full name (at least 2 characters).';
const validatePassword = (p: unknown) =>
  typeof p === 'string' && p.length >= 8 ? null : 'Password must be at least 8 characters.';

function sanitizeUser(u: any) {
  return { id: String(u._id), name: u.name, email: u.email, role: u.role, status: u.status, lastLogin: u.lastLogin ?? null, createdAt: u.createdAt ?? null };
}

// ─── Cloudinary helpers ───────────────────────────────────────────────────────

async function getCloudinary() {
  const { v2: cloudinary } = await import('cloudinary');
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  return cloudinary;
}

async function destroyCloudinaryAssets(refs: ImageAssetRef[]): Promise<string[]> {
  if (!refs.length) return [];
  const hasCloudinary = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
  if (!hasCloudinary) return [];
  const cloudinary = await getCloudinary();
  return destroyImageAssets(refs, (ref) => cloudinary.uploader.destroy(ref.publicId, { resource_type: ref.resourceType }));
}

// ─── Main handler ─────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Content-Type', 'application/json');

  const url = req.url || '/';
  const path = url.split('?')[0].replace(/\/$/, '') || '/';
  const method = req.method?.toUpperCase() || 'GET';

  try {
    await connectDB();
  } catch (err) {
    console.error('[MongoDB] Connection failed:', err instanceof Error ? err.name : 'Unknown error');
  }

  const db = mongoose.connection.readyState === 1;

  // ── POST /api/auth/register ──────────────────────────────────────────────
  if (path === '/api/auth/register' && method === 'POST') {
    const { name, email, password } = req.body || {};
    const err = validateName(name) || validateEmail(email) || validatePassword(password);
    if (err) return res.status(400).json({ error: err });

    const normalized = normalizeEmail(email);
    if (!isPasswordlessAdminEmail(normalized)) {
      return res.status(403).json({ error: 'Registration is restricted to authorized administrators.' });
    }

    if (!db) return res.status(503).json({ error: 'Account service is temporarily unavailable.' });
    const exists = await User.exists({ email: normalized });
    if (exists) return res.status(409).json({ error: 'An account with this email already exists.' });

    try {
      const hash = await bcrypt.hash(password, 12);
      const user = await User.create({ name: name.trim(), email: normalized, passwordHash: hash, role: 'admin', status: 'active', lastLogin: new Date() });
      const token = signToken({ email: user.email, name: user.name, role: 'admin', uid: String(user._id), tokenVersion: user.tokenVersion });
      setCookie(res, token);
      return res.status(201).json({ success: true, user: sanitizeUser(user) });
    } catch (e: any) {
      if (e?.code === 11000) return res.status(409).json({ error: 'An account with this email already exists.' });
      return res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
  }

  // ── POST /api/auth/login ─────────────────────────────────────────────────
  if (path === '/api/auth/login' && method === 'POST') {
    const { email, password } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email address is required.' });
    const normalized = normalizeEmail(email);

    if (!isPasswordlessAdminEmail(normalized)) {
      return res.status(401).json({ error: 'Incorrect email or password.' });
    }

    const ip = String((req.headers['x-forwarded-for'] as string) || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    if (isLoginBlocked(ip, normalized)) {
      return res.status(429).json({ error: 'Too many failed attempts. Please wait 15 minutes and try again.' });
    }

    if (!db) return res.status(503).json({ error: 'Account service is temporarily unavailable.' });
    if (typeof password !== 'string' || !password) return res.status(400).json({ error: 'Password is required.' });

    const user = await User.findOne({ email: normalized }).select('+passwordHash');
    const ok = user?.passwordHash ? await bcrypt.compare(password, user.passwordHash) : false;
    if (!user || !ok) {
      recordLoginFailure(ip, normalized);
      return res.status(401).json({ error: 'Incorrect email or password.' });
    }
    if (user.status !== 'active') return res.status(403).json({ error: 'This account is not active.' });

    clearLoginFailures(ip, normalized);
    user.lastLogin = new Date();
    await user.save();
    const token = signToken({ email: user.email, name: user.name, role: 'admin', uid: String(user._id), tokenVersion: user.tokenVersion });
    setCookie(res, token);
    return res.status(200).json({ success: true, authorized: true, user: sanitizeUser(user) });
  }

  // ── POST /api/auth/logout ────────────────────────────────────────────────
  if (path === '/api/auth/logout' && method === 'POST') {
    const p = verifyToken(getToken(req));
    if (p?.uid && db) {
      await User.updateOne({ _id: p.uid, tokenVersion: p.tokenVersion }, { $inc: { tokenVersion: 1 } }).catch(() => {});
    }
    clearCookie(res);
    return res.status(200).json({ success: true });
  }

  // ── GET /api/auth/me ─────────────────────────────────────────────────────
  if (path === '/api/auth/me' && method === 'GET') {
    const session = await resolveSession(getToken(req));
    if (!session) return res.status(200).json({ authenticated: false, authorized: false, user: null });
    return res.status(200).json({
      authenticated: true,
      authorized: session.role === 'admin' || session.role === 'agent',
      user: { email: session.email, name: session.name, role: session.role },
    });
  }

  // ── GET /api/properties ──────────────────────────────────────────────────
  if (path === '/api/properties' && method === 'GET') {
    if (!db) return res.status(200).json([]);
    try {
      const { keyword, propertyType, listingType, minPrice, maxPrice, bedrooms, sort } = req.query as any;
      const q: any = {};
      if (keyword) { const r = new RegExp(String(keyword), 'i'); q.$or = [{ title: r }, { description: r }, { 'location.neighborhood': r }, { 'location.city': r }]; }
      if (propertyType && propertyType !== 'All') q.propertyType = propertyType;
      if (listingType && listingType !== 'All') q.listingType = listingType;
      if (minPrice || maxPrice) { q.price = {}; if (minPrice) q.price.$gte = Number(minPrice); if (maxPrice) q.price.$lte = Number(maxPrice); }
      if (bedrooms && bedrooms !== 'Any') q.bedrooms = { $gte: Number(bedrooms) };
      let exec = Property.find(q);
      if (sort === 'price-asc') exec = exec.sort({ price: 1 });
      else if (sort === 'price-desc') exec = exec.sort({ price: -1 });
      else exec = exec.sort({ featured: -1, createdAt: -1 });
      return res.status(200).json(await exec.lean());
    } catch {
      return res.status(500).json({ error: 'Failed to retrieve properties.' });
    }
  }

  // ── GET /api/properties/:id ──────────────────────────────────────────────
  const propMatch = path.match(/^\/api\/properties\/([^/]+)$/);
  if (propMatch && method === 'GET') {
    if (!db) return res.status(503).json({ error: 'Database unavailable.' });
    const id = propMatch[1];
    const prop = await Property.findOne({ $or: [{ slug: id }, { _id: mongoose.isValidObjectId(id) ? id : null }] }).lean();
    if (!prop) return res.status(404).json({ error: 'Property not found.' });
    return res.status(200).json(prop);
  }

  // ── POST /api/properties ─────────────────────────────────────────────────
  if (path === '/api/properties' && method === 'POST') {
    const session = await resolveSession(getToken(req));
    if (!session || (session.role !== 'admin' && session.role !== 'agent')) return res.status(401).json({ error: 'Authentication required.' });
    if (!db) return res.status(503).json({ error: 'Database unavailable.' });
    const { title, description, propertyType, listingType, price } = req.body || {};
    if (!title || !description || !propertyType || !listingType || price === undefined) return res.status(400).json({ error: 'Missing required fields.' });
    const imagesError = getPropertyImagesError(req.body?.images);
    if (imagesError) return res.status(400).json({ error: imagesError });
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-' + Date.now().toString().slice(-4);
    try {
      const created = await Property.create({ ...req.body, slug, price: Number(price) });
      return res.status(201).json(created);
    } catch (e: any) {
      const isValidation = e?.name === 'ValidationError';
      return res.status(isValidation ? 400 : 500).json({
        error: isValidation ? `Validation error: ${e.message}` : 'Failed to create property.',
      });
    }
  }

  // ── PATCH /api/properties/:id ────────────────────────────────────────────
  if (propMatch && method === 'PATCH') {
    const session = await resolveSession(getToken(req));
    if (!session || (session.role !== 'admin' && session.role !== 'agent')) return res.status(401).json({ error: 'Authentication required.' });
    if (!db) return res.status(503).json({ error: 'Database unavailable.' });
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some((key) => key.startsWith('$') || key.startsWith('images.'))) {
      return res.status(400).json({ error: 'Invalid property update. Provide photos as a complete list.' });
    }
    const imagesError = getPropertyImagesError(req.body?.images);
    if (imagesError) return res.status(400).json({ error: imagesError });
    const updated = await Property.findByIdAndUpdate(propMatch[1], req.body, { new: true });
    if (!updated) return res.status(404).json({ error: 'Property not found.' });
    return res.status(200).json(updated);
  }

  // ── DELETE /api/properties/:id ───────────────────────────────────────────
  if (propMatch && method === 'DELETE') {
    const session = await resolveSession(getToken(req));
    if (!session) return res.status(401).json({ error: 'Authentication required.' });
    if (session.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
    if (!db) return res.status(503).json({ error: 'Database unavailable.' });

    const id = propMatch[1];
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ error: 'Property not found.' });

    try {
      const property = await Property.findById(id).lean();
      if (!property) return res.status(404).json({ error: 'Property not found.' });

      const failed = await destroyCloudinaryAssets(getImageAssetRefs(property.images as unknown[]));
      if (failed.length > 0) {
        console.error(`[Delete] Cloudinary failed to remove ${failed.length} asset(s) for property ${id}:`, failed);
        return res.status(500).json({
          error: 'Could not remove all images from Cloudinary. The listing was kept so you can retry.',
          failedPublicIds: failed,
        });
      }

      await Property.deleteOne({ _id: id });
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('[Delete] Failed to delete property:', err);
      return res.status(500).json({ error: 'Failed to delete property.' });
    }
  }

  // ── POST /api/bookings ───────────────────────────────────────────────────
  if (path === '/api/bookings' && method === 'POST') {
    const { firstName, lastName, email, contact } = req.body || {};
    if (!firstName || !lastName || !email || !contact) return res.status(400).json({ error: 'Please provide full contact details.' });
    if (db) await Booking.create(req.body).catch(() => {});
    return res.status(201).json({ success: true });
  }

  // ── POST /api/contact ────────────────────────────────────────────────────
  if (path === '/api/contact' && method === 'POST') {
    const { firstName, lastName, email, comments } = req.body || {};
    if (!firstName || !lastName || !email || !comments) return res.status(400).json({ error: 'All fields are required.' });
    if (db) await Inquiry.create(req.body).catch(() => {});
    return res.status(201).json({ success: true });
  }

  // ── Admin routes ─────────────────────────────────────────────────────────
  if (path.startsWith('/api/admin/')) {
    const session = await resolveSession(getToken(req));
    if (!session || session.role !== 'admin') return res.status(401).json({ error: 'Administrator access required.' });

    if (path === '/api/admin/users' && method === 'GET') {
      if (!db) return res.status(503).json({ error: 'Database unavailable.' });
      const users = await User.find({}).sort({ createdAt: -1 }).limit(500).lean();
      return res.status(200).json(users.map(sanitizeUser));
    }

    if (path === '/api/admin/bookings' && method === 'GET') {
      if (!db) return res.status(503).json({ error: 'Database unavailable.' });
      return res.status(200).json(await Booking.find().sort({ createdAt: -1 }).lean());
    }

    if (path === '/api/admin/inquiries' && method === 'GET') {
      if (!db) return res.status(503).json({ error: 'Database unavailable.' });
      return res.status(200).json(await Inquiry.find().sort({ createdAt: -1 }).lean());
    }
  }

  // ── POST /api/auth/forgot-password ───────────────────────────────────────
  if (path === '/api/auth/forgot-password' && method === 'POST') {
    return res.status(200).json({ success: true, message: 'If an account exists, a reset request has been recorded.' });
  }

  // Only metadata passes through this function; the browser sends photo bytes to Cloudinary.
  if ((path === '/api/upload' && (method === 'GET' || method === 'POST')) ||
      (path === '/api/upload/complete' && method === 'POST')) {
    const session = await resolveSession(getToken(req));
    if (!session) return res.status(401).json({ error: 'Authentication required.' });
    if (session.role !== 'admin' && session.role !== 'agent') {
      return res.status(403).json({ error: 'Property management access required.' });
    }

    let maxBytes: number;
    try {
      maxBytes = getMaxImageBytes(process.env.PROPERTY_IMAGE_MAX_MB?.trim());
    } catch (err) {
      console.error('[Cloudinary upload] Invalid maximum:', err instanceof Error ? err.message : 'Unknown error');
      return res.status(503).json({ error: 'Photo uploads are unavailable. Try again later.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    if (method === 'GET') return res.status(200).json({ maxBytes });

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
    const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
    const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();

    if (!cloudName || !apiKey || !apiSecret) {
      console.error('[Cloudinary upload] Missing Cloudinary environment variables.');
      return res.status(503).json({ error: 'Photo uploads are unavailable. Try again later.' });
    }

    const { folder, uploadId, bytes, format } = req.body ?? {};
    if (typeof folder !== 'string' || !/^property-images\/(new|[a-f0-9]{24})$/.test(folder) ||
        typeof uploadId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(uploadId)) {
      return res.status(400).json({ error: 'Invalid photo upload destination.' });
    }
    const assetName = `${session.uid}-${uploadId}`;
    const publicId = `${folder}/${assetName}`;
    const maxSizeError = `The photo exceeds the ${maxBytes / MEBIBYTE} MB upload limit.`;
    const isAllowedFormat = (value: unknown) => CLOUDINARY_IMAGE_FORMATS.some((allowed) => allowed === value);
    const cloudinary = await getCloudinary();

    if (path === '/api/upload/complete') {
      try {
        const asset = await cloudinary.api.resource(publicId, { resource_type: 'image', type: 'upload', timeout: 15_000 });
        if (asset.public_id !== publicId || asset.resource_type !== 'image' ||
            typeof asset.secure_url !== 'string' || !asset.secure_url.startsWith('https://') ||
            !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) {
          console.error('[Cloudinary upload] Unexpected asset metadata:', publicId);
          return res.status(502).json({ error: 'Could not verify the uploaded photo. Retry to verify it again.' });
        }
        if (!isAllowedFormat(asset.format) || asset.bytes > maxBytes) {
          const destroyOptions = { resource_type: 'image', timeout: 15_000 };
          const result = await cloudinary.uploader.destroy(publicId, destroyOptions);
          if (result.result !== 'ok' && result.result !== 'not found') throw new Error('Rejected asset could not be removed.');
          return asset.bytes > maxBytes
            ? res.status(413).json({ error: maxSizeError })
            : res.status(415).json({ error: 'Cloudinary detected an unsupported photo format.' });
        }
        return res.status(200).json({
          publicId, secureUrl: asset.secure_url, resourceType: 'image', format: asset.format,
          bytes: asset.bytes, width: asset.width, height: asset.height,
        });
      } catch (err) {
        console.error('[Cloudinary upload] Asset verification or cleanup failed:', publicId, err instanceof Error ? err.name : 'Provider error');
        return res.status(502).json({ error: 'Could not verify the uploaded photo. Retry to verify it again.' });
      }
    }

    if (!Number.isSafeInteger(bytes) || bytes <= 0) return res.status(400).json({ error: 'Invalid photo size.' });
    if (bytes > maxBytes) return res.status(413).json({ error: maxSizeError });
    if (!isAllowedFormat(format)) return res.status(415).json({ error: 'Unsupported photo format.' });

    const params = {
      allowed_formats: CLOUDINARY_IMAGE_FORMATS.join(','),
      folder,
      overwrite: 'false',
      public_id: assetName,
      timestamp: Math.floor(Date.now() / 1000),
    };
    const signature = cloudinary.utils.api_sign_request(params, apiSecret);
    return res.status(200).json({ signature, cloudName, apiKey, params });
  }

  // ── DELETE /api/images/:publicId ─────────────────────────────────────────
  const imgMatch = path.match(/^\/api\/images\/(.+)$/);
  if (imgMatch && method === 'DELETE') {
    const session = await resolveSession(getToken(req));
    if (!session || (session.role !== 'admin' && session.role !== 'agent')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const publicId = decodeURIComponent(imgMatch[1]);
    const hasCloudinary = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
    if (hasCloudinary) {
      try {
        const cloudinary = await getCloudinary();
        await cloudinary.uploader.destroy(publicId);
      } catch {
        // Cloudinary delete is best-effort
      }
    }
    return res.status(200).json({ success: true, publicId });
  }

  return res.status(404).json({ error: 'API route not found.' });
}
