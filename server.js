const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "papa-admin";   // change this!

/* ---------- menu (prices in piasters: 14000 = 140 EGP; the server owns the prices) ---------- */
const MENU = [
  { id: "margherita", cat: "pizza", name: "Margherita", emoji: "🍕", price: 14000, desc: "Tomato, mozzarella, fresh basil." },
  { id: "pepperoni", cat: "pizza", name: "Pepperoni Classic", emoji: "🍕", price: 17000, desc: "Double pepperoni, extra cheese." },
  { id: "veggie", cat: "pizza", name: "Garden Veggie", emoji: "🥬", price: 15000, desc: "Peppers, olives, mushrooms, spinach." },
  { id: "bbq", cat: "pizza", name: "BBQ Chicken", emoji: "🍗", price: 18500, desc: "Smoky BBQ sauce, chicken, red onion." },
  { id: "cheese4", cat: "pizza", name: "Four Cheese", emoji: "🧀", price: 17500, desc: "Mozzarella, cheddar, parmesan, blue." },
  { id: "inferno", cat: "pizza", name: "Spicy Inferno", emoji: "🌶️", price: 18000, desc: "Jalapeños, chili oil, spicy salami." },
  { id: "knots", cat: "sides", name: "Garlic Knots", emoji: "🥖", price: 7000, desc: "Six knots, herb butter." },
  { id: "wings", cat: "sides", name: "Crispy Wings", emoji: "🍗", price: 12000, desc: "Eight wings, your choice of dip." },
  { id: "salad", cat: "sides", name: "Caesar Salad", emoji: "🥗", price: 9500, desc: "Crisp romaine, parmesan, croutons." },
  { id: "lemonade", cat: "drinks", name: "Lemonade", emoji: "🍋", price: 4500, desc: "Fresh squeezed." },
  { id: "cola", cat: "drinks", name: "Cola", emoji: "🥤", price: 3000, desc: "Ice cold." },
  { id: "tea", cat: "drinks", name: "Iced Tea", emoji: "🧊", price: 4500, desc: "Peach or lemon." }
];
const BYID = Object.fromEntries(MENU.map((m) => [m.id, m]));
const DELIVERY_FEE = 3000, MIN_DELIVERY = 20000;   // in piasters: 30 EGP fee, 200 EGP minimum

/* ---------- reservation rules ---------- */
const SLOTS = [];
for (let h = 11; h <= 21; h++) for (const m of ["00", "30"]) SLOTS.push(`${String(h).padStart(2, "0")}:${m}`);
const SEATS_PER_SLOT = 40, MAX_GUESTS = 12, MAX_DAYS_AHEAD = 60;

/* ---------- tiny JSON database ---------- */
const FILE = path.join(__dirname, "data", "db.json");
let db = { orders: [], reservations: [] };
try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}
let pending = null;
const save = () => {                       // debounce disk writes
  clearTimeout(pending);
  pending = setTimeout(() => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(db, null, 2));
  }, 200);
};

/* ---------- helpers ---------- */
const clean = (v, max) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);
const validPhone = (p) => /^\+?[\d\s()-]{7,20}$/.test(p);
const today = () => new Date().toISOString().slice(0, 10);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

app.disable("x-powered-by");
app.use((req, res, next) => {              // basic security headers
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
  next();
});
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

/* simple rate limit: 40 writes per minute per IP */
const hits = new Map();
app.use("/api", (req, res, next) => {
  if (req.method === "GET") return next();
  const now = Date.now(), list = (hits.get(req.ip) || []).filter((t) => now - t < 60000);
  if (list.length >= 40) return bad(res, "Too many requests, slow down.", 429);
  list.push(now); hits.set(req.ip, list); next();
});

/* ---------- menu ---------- */
app.get("/api/menu", (req, res) => res.json(MENU));

/* ---------- orders ---------- */
const seenKeys = new Map();                 // Idempotency-Key -> response
const watchers = new Map();                 // orderId -> Set of SSE responses
const FLOW = { pickup: ["received", "baking", "ready"], delivery: ["received", "baking", "on_the_way", "delivered"] };

function setStatus(order, status) {
  order.status = status;
  save();
  (watchers.get(order.id) || new Set()).forEach((r) => r.write(`data: ${JSON.stringify({ status })}\n\n`));
}
function runKitchen(order) {                // pretend kitchen: moves the order along
  FLOW[order.type].slice(1).forEach((s, i) => setTimeout(() => setStatus(order, s), (i + 1) * 12000));
}

app.post("/api/orders", (req, res) => {
  const key = req.get("Idempotency-Key");
  if (key && seenKeys.has(key)) return res.status(200).json(seenKeys.get(key));

  const b = req.body || {};
  const name = clean(b.name, 60), phone = clean(b.phone, 20), note = clean(b.note, 200);
  const type = b.type === "delivery" ? "delivery" : "pickup";
  const address = clean(b.address, 150);
  if (name.length < 2) return bad(res, "Please enter your name.");
  if (!validPhone(phone)) return bad(res, "Please enter a valid phone number.");
  if (type === "delivery" && address.length < 6) return bad(res, "Please enter a delivery address.");
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) return bad(res, "Your cart is empty.");

  let subtotal = 0; const items = [];
  for (const it of b.items) {
    const m = BYID[it.id], qty = Math.floor(Number(it.qty));
    if (!m || !(qty >= 1 && qty <= 20)) return bad(res, "Invalid item in cart.");
    subtotal += m.price * qty;
    items.push({ id: m.id, name: m.name, qty, price: m.price });
  }
  if (type === "delivery" && subtotal < MIN_DELIVERY) return bad(res, "Delivery minimum is 200 EGP.");
  const fee = type === "delivery" ? DELIVERY_FEE : 0;

  const order = {
    id: "PJ-" + crypto.randomBytes(3).toString("hex").toUpperCase(),
    name, phone, type, address: type === "delivery" ? address : "", note, items,
    subtotal, fee, total: subtotal + fee, status: "received", createdAt: new Date().toISOString()
  };
  db.orders.push(order); save(); runKitchen(order);
  const out = { id: order.id, total: order.total, type, flow: FLOW[type] };
  if (key) seenKeys.set(key, out);
  res.status(201).json(out);
});

app.get("/api/orders/:id", (req, res) => {
  const o = db.orders.find((x) => x.id === req.params.id);
  o ? res.json({ id: o.id, status: o.status, type: o.type, total: o.total, flow: FLOW[o.type] }) : bad(res, "Order not found.", 404);
});

app.get("/api/orders/:id/stream", (req, res) => {   // live updates (Server-Sent Events)
  const o = db.orders.find((x) => x.id === req.params.id);
  if (!o) return bad(res, "Order not found.", 404);
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ status: o.status })}\n\n`);
  if (!watchers.has(o.id)) watchers.set(o.id, new Set());
  watchers.get(o.id).add(res);
  req.on("close", () => watchers.get(o.id)?.delete(res));
});

/* ---------- reservations ---------- */
const seatsLeft = (date, time) =>
  SEATS_PER_SLOT - db.reservations.filter((r) => r.date === date && r.time === time).reduce((n, r) => n + r.guests, 0);

app.get("/api/availability", (req, res) => {
  const { date } = req.query, guests = Math.floor(Number(req.query.guests)) || 1;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return bad(res, "Pick a date.");
  res.json(SLOTS.map((time) => ({ time, ok: seatsLeft(date, time) >= guests })));
});

app.post("/api/reservations", (req, res) => {
  const b = req.body || {};
  const name = clean(b.name, 60), phone = clean(b.phone, 20), note = clean(b.note, 200);
  const date = String(b.date || ""), time = String(b.time || ""), guests = Math.floor(Number(b.guests));
  if (name.length < 2) return bad(res, "Please enter your name.");
  if (!validPhone(phone)) return bad(res, "Please enter a valid phone number.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today()) return bad(res, "Choose today or a future date.");
  if (date > new Date(Date.now() + MAX_DAYS_AHEAD * 864e5).toISOString().slice(0, 10)) return bad(res, "We book up to 60 days ahead.");
  if (!SLOTS.includes(time)) return bad(res, "Choose a valid time (11:00 to 21:30).");
  if (!(guests >= 1 && guests <= MAX_GUESTS)) return bad(res, "Parties are 1 to 12 guests. Call us for bigger groups!");
  if (seatsLeft(date, time) < guests)
    return res.status(409).json({ error: "Sorry, that time is full.", suggestions: SLOTS.filter((t) => seatsLeft(date, t) >= guests).slice(0, 4) });

  const r = { id: "R-" + crypto.randomBytes(2).toString("hex").toUpperCase(), name, phone, date, time, guests, note, createdAt: new Date().toISOString() };
  db.reservations.push(r); save();
  res.status(201).json({ id: r.id, date, time, guests });
});

/* ---------- admin (send header  x-admin-key: <ADMIN_KEY>) ---------- */
const admin = (req, res, next) => (req.get("x-admin-key") === ADMIN_KEY ? next() : bad(res, "Unauthorized.", 401));
app.get("/api/admin/orders", admin, (req, res) => res.json(db.orders.slice().reverse()));
app.get("/api/admin/reservations", admin, (req, res) => res.json(db.reservations.slice().sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))));
app.delete("/api/admin/reservations/:id", admin, (req, res) => {
  const n = db.reservations.length;
  db.reservations = db.reservations.filter((r) => r.id !== req.params.id);
  save();
  db.reservations.length < n ? res.json({ ok: true }) : bad(res, "Not found.", 404);
});

app.use("/api", (req, res) => bad(res, "Not found.", 404));
app.listen(PORT, () => console.log(`Papa Johns running at http://localhost:${PORT}`));