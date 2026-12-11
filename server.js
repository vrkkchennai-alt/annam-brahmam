// Annam Brahmam shop: storefront + order API + admin
// Run: npm install && ADMIN_PASSWORD=yourpass npm start
const express = require("express");
const { DatabaseSync } = require("node:sqlite"); // built into Node 22.13+, nothing to compile
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const PORT = process.env.PORT || 3000;
// trim spaces and stray quotes that are easy to paste into the hosting dashboard by mistake
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "change-me").trim().replace(/^["']|["']$/g, "") || "change-me";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const UPLOADS = path.join(DATA_DIR, "uploads");
fs.mkdirSync(UPLOADS, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "shop.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL, name TEXT NOT NULL, kind TEXT, size TEXT,
  price INTEGER, available INTEGER NOT NULL DEFAULT 1, sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
  name TEXT, phone TEXT, address TEXT, pin TEXT,
  items_json TEXT NOT NULL, subtotal INTEGER, delivery INTEGER, total INTEGER,
  utr TEXT, status TEXT NOT NULL DEFAULT 'pending', note TEXT,
  updated_at TEXT
);
`);

// add the photo column to databases created before photos existed
if (!db.prepare("PRAGMA table_info(products)").all().some(c => c.name === "image"))
  db.exec("ALTER TABLE products ADD COLUMN image TEXT");

// ---- seed settings + products on first run ----
const DEFAULT_SETTINGS = {
  shopName: "Annam Brahmam", upiId: "annambrahmam@upi", payeeName: "Annam Brahmam",
  whatsapp: "919999999999", delivery: "60", freeAbove: "1000"
};
const insSetting = db.prepare("INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)");
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);

if (db.prepare("SELECT COUNT(*) c FROM products").get().c === 0) {
  const seed = require("./products.seed.json");
  const ins = db.prepare("INSERT INTO products (category,name,kind,size,price,available,sort) VALUES (?,?,?,?,?,?,?)");
  db.exec("BEGIN");
  seed.forEach((p, i) => ins.run(p.category, p.name, p.kind, p.size, p.price, 1, i));
  db.exec("COMMIT");
}

const getSettings = () => Object.fromEntries(db.prepare("SELECT key,value FROM settings").all().map(r => [r.key, r.value]));
const CATEGORIES = ["Traditional Rice", "Flours & Mixes", "Podi", "Pickles", "Sweets", "Snacks", "Rice Ice Creams"];
const STATUSES = ["pending", "paid", "packed", "shipped", "delivered", "cancelled"];

const app = express();
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));
// product photos live on the persistent disk, so they survive redeploys
app.use("/uploads", express.static(UPLOADS, { maxAge: "30d", immutable: true }));

// ---------- public API ----------
app.get("/api/catalog", (req, res) => {
  const s = getSettings();
  const products = db.prepare("SELECT id,category,name,kind,size,price,image FROM products WHERE available=1 ORDER BY sort,id").all();
  res.json({
    categories: CATEGORIES,
    products,
    shop: { name: s.shopName, upiId: s.upiId, payeeName: s.payeeName, whatsapp: s.whatsapp,
            delivery: +s.delivery, freeAbove: +s.freeAbove }
  });
});

function newOrderId() {
  const d = new Date(); const ymd = d.toISOString().slice(2, 10).replace(/-/g, "");
  return "AB" + ymd + crypto.randomInt(1000, 9999);
}

app.post("/api/orders", (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").trim().slice(0, 80);
  const phone = String(b.phone || "").replace(/\D/g, "");
  const address = String(b.address || "").trim().slice(0, 400);
  const pin = String(b.pin || "").trim();
  const utr = String(b.utr || "").replace(/\D/g, "");
  if (!name) return res.status(400).json({ error: "Enter your name." });
  if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: "Enter a 10-digit mobile number." });
  if (address.length < 10) return res.status(400).json({ error: "Enter your full delivery address." });
  if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: "Enter a 6-digit PIN code." });
  if (!/^\d{12}$/.test(utr)) return res.status(400).json({ error: "Enter the 12-digit UPI transaction ID (UTR)." });
  if (db.prepare("SELECT 1 FROM orders WHERE utr=? AND status!='cancelled'").get(utr))
    return res.status(409).json({ error: "This UTR is already used on another order. Check the number in your payment app." });

  // Prices always come from the database, never from the browser
  const getP = db.prepare("SELECT * FROM products WHERE id=? AND available=1");
  const items = [];
  for (const it of Array.isArray(b.items) ? b.items.slice(0, 60) : []) {
    const p = getP.get(+it.id); const qty = Math.min(50, Math.max(0, parseInt(it.qty) || 0));
    if (!p || p.price == null || !qty) continue;
    items.push({ id: p.id, name: p.name, size: p.size, price: p.price, qty });
  }
  if (!items.length) return res.status(400).json({ error: "Your cart is empty or items are no longer available." });

  const s = getSettings();
  const subtotal = items.reduce((a, i) => a + i.price * i.qty, 0);
  const delivery = subtotal >= +s.freeAbove ? 0 : +s.delivery;
  const total = subtotal + delivery;
  if (b.expectedTotal != null && +b.expectedTotal !== total)
    return res.status(409).json({ error: `Prices changed. Your new total is ₹${total}. Please pay the difference or refresh the page.`, total });

  const id = newOrderId(); const now = new Date().toISOString();
  db.prepare(`INSERT INTO orders (id,created_at,name,phone,address,pin,items_json,subtotal,delivery,total,utr,status,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?)`)
    .run(id, now, name, phone, address, pin, JSON.stringify(items), subtotal, delivery, total, utr, now);
  res.json({ id, total, status: "pending" });
});

// Customer order tracking: needs order ID + phone
app.get("/api/orders/track", (req, res) => {
  const id = String(req.query.id || "").trim().toUpperCase();
  const phone = String(req.query.phone || "").replace(/\D/g, "");
  const o = db.prepare("SELECT * FROM orders WHERE id=? AND phone=?").get(id, phone);
  if (!o) return res.status(404).json({ error: "No order found with that order ID and mobile number." });
  res.json(publicOrder(o));
});
const publicOrder = o => ({ id: o.id, created_at: o.created_at, status: o.status, total: o.total,
  subtotal: o.subtotal, delivery: o.delivery, items: JSON.parse(o.items_json), note: o.note });

// ---------- admin API ----------
const sessions = new Map(); // token -> expiry
function auth(req, res, next) {
  const t = (req.headers.authorization || "").replace("Bearer ", "");
  const exp = sessions.get(t);
  if (!exp || exp < Date.now()) return res.status(401).json({ error: "Please log in again." });
  next();
}
app.post("/api/admin/login", (req, res) => {
  const pw = String((req.body || {}).password || "").trim();
  const ok = pw.length === ADMIN_PASSWORD.length &&
    crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
  if (!ok) return res.status(401).json({ error: "Wrong password." });
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, Date.now() + 12 * 3600e3);
  res.json({ token });
});

app.get("/api/admin/orders", auth, (req, res) => {
  const st = String(req.query.status || "");
  const rows = STATUSES.includes(st)
    ? db.prepare("SELECT * FROM orders WHERE status=? ORDER BY created_at DESC").all(st)
    : db.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT 500").all();
  const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) c FROM orders GROUP BY status").all().map(r => [r.status, r.c]));
  const today = new Date().toISOString().slice(0, 10);
  const sales = db.prepare("SELECT COALESCE(SUM(total),0) t FROM orders WHERE status NOT IN ('pending','cancelled')").get().t;
  const todayCount = db.prepare("SELECT COUNT(*) c FROM orders WHERE substr(created_at,1,10)=?").get(today).c;
  res.json({ orders: rows.map(o => ({ ...o, items: JSON.parse(o.items_json), items_json: undefined })), counts, sales, todayCount });
});

app.patch("/api/admin/orders/:id", auth, (req, res) => {
  const { status, note } = req.body || {};
  if (status && !STATUSES.includes(status)) return res.status(400).json({ error: "Unknown status." });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Order not found." });
  db.prepare("UPDATE orders SET status=?, note=?, updated_at=? WHERE id=?")
    .run(status || o.status, note != null ? String(note).slice(0, 300) : o.note, new Date().toISOString(), o.id);
  res.json({ ok: true });
});

app.get("/api/admin/products", auth, (req, res) =>
  res.json({ products: db.prepare("SELECT * FROM products ORDER BY sort,id").all(), categories: CATEGORIES }));

app.put("/api/admin/products/:id", auth, (req, res) => {
  const b = req.body || {};
  const p = db.prepare("SELECT * FROM products WHERE id=?").get(+req.params.id);
  if (!p) return res.status(404).json({ error: "Product not found." });
  const price = b.price === "" || b.price == null ? null : Math.max(0, parseInt(b.price));
  db.prepare("UPDATE products SET name=?, size=?, price=?, available=? WHERE id=?")
    .run(String(b.name ?? p.name).slice(0, 100), String(b.size ?? p.size).slice(0, 30), Number.isNaN(price) ? p.price : price,
         b.available === undefined ? p.available : (b.available ? 1 : 0), p.id);
  res.json({ ok: true });
});

app.post("/api/admin/products", auth, (req, res) => {
  const b = req.body || {};
  if (!b.name || !CATEGORIES.includes(b.category)) return res.status(400).json({ error: "Enter a name and pick a category." });
  const price = b.price === "" || b.price == null ? null : Math.max(0, parseInt(b.price) || 0);
  const r = db.prepare("INSERT INTO products (category,name,kind,size,price,available,sort) VALUES (?,?,?,?,?,1,999)")
    .run(b.category, String(b.name).slice(0, 100), String(b.kind || "").slice(0, 40), String(b.size || "").slice(0, 30), price);
  res.json({ id: Number(r.lastInsertRowid) });
});

// ---- product photos (browser shrinks the photo to JPEG before sending) ----
const SIGS = { jpg: [0xff, 0xd8, 0xff], png: [0x89, 0x50, 0x4e, 0x47], webp: [0x52, 0x49, 0x46, 0x46] };
const removePhoto = file => { if (file) fs.rm(path.join(UPLOADS, path.basename(file)), { force: true }, () => {}); };
app.put("/api/admin/products/:id/photo", auth, express.raw({ type: "image/*", limit: "6mb" }), (req, res) => {
  const p = db.prepare("SELECT * FROM products WHERE id=?").get(+req.params.id);
  if (!p) return res.status(404).json({ error: "Product not found." });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "No photo received. Pick a JPG or PNG photo." });
  const ext = Object.keys(SIGS).find(k => SIGS[k].every((b, i) => buf[i] === b));
  if (!ext) return res.status(400).json({ error: "That file is not a JPG, PNG or WebP photo." });
  const name = `p${p.id}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS, name), buf);
  db.prepare("UPDATE products SET image=? WHERE id=?").run(name, p.id);
  removePhoto(p.image);
  res.json({ image: name });
});
app.delete("/api/admin/products/:id/photo", auth, (req, res) => {
  const p = db.prepare("SELECT * FROM products WHERE id=?").get(+req.params.id);
  if (!p) return res.status(404).json({ error: "Product not found." });
  db.prepare("UPDATE products SET image=NULL WHERE id=?").run(p.id);
  removePhoto(p.image);
  res.json({ ok: true });
});

app.get("/api/admin/settings", auth, (req, res) => res.json(getSettings()));
app.put("/api/admin/settings", auth, (req, res) => {
  const up = db.prepare("UPDATE settings SET value=? WHERE key=?");
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (req.body[k] != null) up.run(String(req.body[k]).trim().slice(0, 100), k);
  res.json(getSettings());
});

app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));
app.get("/track", (req, res) => res.sendFile(path.join(__dirname, "public", "track.html")));

app.listen(PORT, () => {
  console.log(`Admin password is ${process.env.ADMIN_PASSWORD ? "set from ADMIN_PASSWORD (" + ADMIN_PASSWORD.length + " characters)" : "NOT set: using the default"}`);
  console.log(`Annam Brahmam shop running at http://localhost:${PORT}  (admin: /admin)`);
  if (ADMIN_PASSWORD === "change-me") console.log("WARNING: set ADMIN_PASSWORD before going live.");
});
