require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const path = require('path');

const { MONGODB_URI, JWT_SECRET, ADMIN_PASSWORD, ADMIN_USER = 'admin', PORT = 3000 } = process.env;
for (const [k, v] of Object.entries({ MONGODB_URI, JWT_SECRET, ADMIN_PASSWORD })) {
  if (!v) { console.error(`Thiếu biến môi trường ${k}`); process.exit(1); }
}

// ---------- Models ----------
const Status = mongoose.model('Status', new mongoose.Schema({
  name: { type: String, required: true, unique: true, trim: true },
  color: { type: String, default: '#64748b' },
  builtin: { type: Boolean, default: false },
}));
// Ảnh lưu thẳng trong MongoDB -> không cần volume khi deploy
const Image = mongoose.model('Image', new mongoose.Schema({
  data: Buffer, mime: String,
}));
const Equipment = mongoose.model('Equipment', new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  category: { type: String, trim: true, default: '' },
  serial: { type: String, trim: true, default: '' },
  location: { type: String, trim: true, default: '' },
  note: { type: String, trim: true, default: '' },
  status: { name: String, color: String },
  imageId: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true }));

const DEFAULT_STATUSES = [
  { name: 'Sẵn sàng', color: '#2e9e5b' },
  { name: 'Đang sử dụng', color: '#2f6fdb' },
  { name: 'Đang cho thuê', color: '#8a5cf6' },
  { name: 'Đang bảo trì', color: '#e08a00' },
  { name: 'Hỏng', color: '#d33a3a' },
];

// ---------- App ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_, f, cb) => cb(/^image\/(jpeg|png|webp|gif)$/.test(f.mimetype) ? null : new Error('Chỉ nhận ảnh JPG, PNG, WEBP, GIF'), true),
});

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const admin = (req, res, next) => {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    jwt.verify(t, JWT_SECRET);
    next();
  } catch { res.status(401).json({ error: 'Cần đăng nhập admin' }); }
};

app.get('/healthz', (_, res) => res.send('ok'));

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (username === ADMIN_USER && password === ADMIN_PASSWORD) {
    return res.json({ token: jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '7d' }) });
  }
  res.status(401).json({ error: 'Sai tài khoản hoặc mật khẩu' });
});

// Trạng thái
app.get('/api/statuses', wrap(async (_, res) => res.json(await Status.find().sort({ builtin: -1, _id: 1 }))));
app.delete('/api/statuses/:id', admin, wrap(async (req, res) => {
  const s = await Status.findById(req.params.id);
  if (!s) return res.status(404).json({ error: 'Không tìm thấy' });
  if (s.builtin) return res.status(400).json({ error: 'Không xoá được trạng thái có sẵn' });
  await s.deleteOne();
  res.json({ ok: true });
}));

// Thiết bị
async function resolveStatus(body) {
  const name = (body.statusName || '').trim();
  if (!name) return undefined;
  let s = await Status.findOne({ name });
  if (!s) s = await Status.create({ name, color: /^#[0-9a-f]{6}$/i.test(body.statusColor) ? body.statusColor : '#64748b' });
  return { name: s.name, color: s.color };
}
const fields = b => ({ name: b.name, category: b.category, serial: b.serial, location: b.location, note: b.note });

app.get('/api/equipment', wrap(async (req, res) => {
  const { q, status } = req.query;
  const f = {};
  if (status) f['status.name'] = status;
  if (q) {
    const r = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ name: r }, { category: r }, { serial: r }, { location: r }];
  }
  res.json(await Equipment.find(f).sort({ updatedAt: -1 }));
}));

app.post('/api/equipment', admin, upload.single('image'), wrap(async (req, res) => {
  if (!req.body.name?.trim()) return res.status(400).json({ error: 'Cần nhập tên thiết bị' });
  const doc = new Equipment(fields(req.body));
  doc.status = await resolveStatus(req.body) || { name: DEFAULT_STATUSES[0].name, color: DEFAULT_STATUSES[0].color };
  if (req.file) doc.imageId = (await Image.create({ data: req.file.buffer, mime: req.file.mimetype }))._id;
  await doc.save();
  res.status(201).json(doc);
}));

app.put('/api/equipment/:id', admin, upload.single('image'), wrap(async (req, res) => {
  const doc = await Equipment.findById(req.params.id);
  if (!doc) return res.status(404).json({ error: 'Không tìm thấy thiết bị' });
  if (!req.body.name?.trim()) return res.status(400).json({ error: 'Cần nhập tên thiết bị' });
  doc.set(fields(req.body));
  const st = await resolveStatus(req.body);
  if (st) doc.status = st;
  if (req.file) {
    if (doc.imageId) await Image.findByIdAndDelete(doc.imageId);
    doc.imageId = (await Image.create({ data: req.file.buffer, mime: req.file.mimetype }))._id;
  } else if (req.body.removeImage === '1' && doc.imageId) {
    await Image.findByIdAndDelete(doc.imageId);
    doc.imageId = null;
  }
  await doc.save();
  res.json(doc);
}));

app.delete('/api/equipment/:id', admin, wrap(async (req, res) => {
  const doc = await Equipment.findByIdAndDelete(req.params.id);
  if (doc?.imageId) await Image.findByIdAndDelete(doc.imageId);
  res.json({ ok: true });
}));

app.get('/api/images/:id', wrap(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.sendStatus(404);
  const img = await Image.findById(req.params.id);
  if (!img) return res.sendStatus(404);
  res.set('Content-Type', img.mime).set('Cache-Control', 'public, max-age=31536000, immutable').send(img.data);
}));

app.use((err, _req, res, _next) => {
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Ảnh tối đa 5MB' : err.message;
  if (!err.code && !err.message) console.error(err);
  res.status(err.status || 400).json({ error: msg || 'Lỗi máy chủ' });
});

// ---------- Start ----------
mongoose.connect(MONGODB_URI).then(async () => {
  for (const s of DEFAULT_STATUSES) {
    await Status.updateOne({ name: s.name }, { $setOnInsert: { ...s, builtin: true } }, { upsert: true });
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`Studio Gear chạy ở cổng ${PORT}`));
}).catch(e => { console.error('Không kết nối được MongoDB:', e.message); process.exit(1); });
