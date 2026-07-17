/**
 * DELIVERY BACKEND — YAGONA FAYL VERSIYASI
 * ==========================================
 * Bu fayl butun backend'ni (server, autentifikatsiya, buyurtmalar, kuryer
 * taqsimlash, real-time) BITTA faylga birlashtirgan holati — chunki GitHub'ga
 * mobil brauzerdan papka tuzilishini saqlab yuklash qiyin bo'lgani uchun,
 * shu fayl + package.json'ni alohida-alohida "Add file" orqali yuklash kifoya.
 *
 * O'rnatish: README.md'dagi ko'rsatmalarga qarang.
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');

// ================================================================
// 1. MA'LUMOTLAR BAZASI ULANISHI
// ================================================================
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', (err) => console.error('Kutilmagan xato PostgreSQL pool ichida:', err));

// ================================================================
// 2. RASM YUKLASH (multer)
// ================================================================
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});
const fileFilter = (req, file, cb) => {
  const allowed = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowed.includes(file.mimetype)) {
    return cb(new Error('Faqat JPEG, PNG yoki WEBP formatdagi rasm qabul qilinadi'), false);
  }
  cb(null, true);
};
const upload = multer({ storage, fileFilter, limits: { fileSize: 5 * 1024 * 1024 } });

// ================================================================
// 3. MIDDLEWARE (autentifikatsiya, xatolik)
// ================================================================
function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token topilmadi' });
  }
  const token = authHeader.split(' ')[1];
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token yaroqsiz yoki muddati tugagan' });
  }
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Ruxsat yo\'q' });
    }
    next();
  };
}

function errorHandler(err, req, res, next) {
  console.error(err.stack);
  res.status(err.status || 500).json({ error: err.message || 'Server xatosi yuz berdi' });
}

// ================================================================
// 4. AUTENTIFIKATSIYA (telefon + parol — SMS/Telegram shart emas)
// ================================================================
function signToken(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '30d' });
}

async function getSettings() {
  const { rows } = await pool.query(`SELECT * FROM platform_settings WHERE id = 1`);
  return rows[0] || { auto_approve_couriers: false, auto_approve_partners: false };
}

// ---- Mijoz: ro'yxatdan o'tish ----
async function registerClient(req, res, next) {
  try {
    const { phone_number, password, full_name } = req.body;
    if (!phone_number || !password) return res.status(400).json({ error: 'phone_number va password majburiy' });
    if (password.length < 6) return res.status(400).json({ error: 'Parol kamida 6 belgidan iborat bo\'lishi kerak' });

    const password_hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (phone_number, password_hash, full_name) VALUES ($1, $2, $3) RETURNING id`,
      [phone_number, password_hash, full_name || null]
    );
    const token = signToken({ id: rows[0].id, role: 'user', phone: phone_number });
    res.status(201).json({ success: true, token });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Bu raqam allaqachon ro\'yxatdan o\'tgan' });
    next(err);
  }
}

// ---- Kuryer: to'liq ro'yxatdan o'tish (parol + profil + hujjatlar bir vaqtda) ----
async function registerCourier(req, res, next) {
  try {
    const {
      phone_number, password, full_name, birth_date, vehicle_type, region, district,
      id_document_number, driver_license_number, vehicle_plate_number,
    } = req.body;

    if (!phone_number || !password || !full_name || !vehicle_type || !id_document_number) {
      return res.status(400).json({ error: 'phone_number, password, full_name, vehicle_type va id_document_number majburiy' });
    }
    if (password.length < 6) return res.status(400).json({ error: 'Parol kamida 6 belgidan iborat bo\'lishi kerak' });
    if (['moto', 'car'].includes(vehicle_type) && !driver_license_number) {
      return res.status(400).json({ error: 'Moto/avto kuryer uchun haydovchilik guvohnomasi raqami majburiy' });
    }

    const settings = await getSettings();
    const autoApprove = settings.auto_approve_couriers;
    const password_hash = await bcrypt.hash(password, 10);
    const fileUrl = (field) => req.files?.[field]?.[0] ? `/uploads/${req.files[field][0].filename}` : null;

    const { rows } = await pool.query(
      `INSERT INTO couriers (
         phone_number, password_hash, full_name, birth_date, vehicle_type, region, district,
         id_document_number, id_document_photo_url, selfie_photo_url,
         driver_license_number, driver_license_photo_url, vehicle_plate_number, vehicle_photo_url,
         verification_status, is_verified
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [phone_number, password_hash, full_name, birth_date || null, vehicle_type, region || null, district || null,
       id_document_number, fileUrl('id_document_photo'), fileUrl('selfie_photo'),
       driver_license_number || null, fileUrl('driver_license_photo'), vehicle_plate_number || null, fileUrl('vehicle_photo'),
       autoApprove ? 'approved' : 'pending', autoApprove]
    );

    const token = signToken({ id: rows[0].id, role: 'courier', phone: phone_number });
    res.status(201).json({ success: true, token, auto_approved: autoApprove });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Bu raqam allaqachon ro\'yxatdan o\'tgan' });
    next(err);
  }
}

// ---- Hamkor: to'liq ro'yxatdan o'tish ----
async function registerPartner(req, res, next) {
  try {
    const {
      phone_number, password, business_name, business_type, region, district, address_text,
      owner_full_name, owner_passport_number, business_license_number,
    } = req.body;

    if (!phone_number || !password || !business_name || !business_type ||
        !owner_full_name || !owner_passport_number || !business_license_number) {
      return res.status(400).json({
        error: 'phone_number, password, business_name, business_type, owner_full_name, owner_passport_number, business_license_number majburiy',
      });
    }
    if (password.length < 6) return res.status(400).json({ error: 'Parol kamida 6 belgidan iborat bo\'lishi kerak' });

    const settings = await getSettings();
    const autoApprove = settings.auto_approve_partners;
    const password_hash = await bcrypt.hash(password, 10);
    const fileUrl = (field) => req.files?.[field]?.[0] ? `/uploads/${req.files[field][0].filename}` : null;

    const { rows } = await pool.query(
      `INSERT INTO partners (
         owner_phone, password_hash, business_name, business_type, region, district, address_text,
         owner_full_name, owner_passport_number, owner_passport_photo_url,
         business_license_number, business_license_photo_url, storefront_photo_url,
         verification_status, is_active
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [phone_number, password_hash, business_name, business_type, region || null, district || null, address_text || null,
       owner_full_name, owner_passport_number, fileUrl('owner_passport_photo'),
       business_license_number, fileUrl('business_license_photo'), fileUrl('storefront_photo'),
       autoApprove ? 'approved' : 'pending', autoApprove]
    );

    const token = signToken({ id: rows[0].id, role: 'partner', phone: phone_number });
    res.status(201).json({ success: true, token, auto_approved: autoApprove });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Bu raqam allaqachon ro\'yxatdan o\'tgan' });
    next(err);
  }
}

// ---- Kirish (barcha rollar uchun) ----
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const GENERIC_LOGIN_ERROR = 'Telefon raqam yoki parol noto\'g\'ri';

async function login(req, res, next) {
  try {
    const { phone_number, password, role } = req.body;
    if (!phone_number || !password || !role) {
      return res.status(400).json({ error: 'phone_number, password va role majburiy' });
    }

    const table = role === 'courier' ? 'couriers' : role === 'partner' ? 'partners' : 'users';
    const phoneCol = role === 'partner' ? 'owner_phone' : 'phone_number';

    const { rows } = await pool.query(`SELECT * FROM ${table} WHERE ${phoneCol} = $1`, [phone_number]);
    if (rows.length === 0) return res.status(401).json({ error: GENERIC_LOGIN_ERROR });

    const account = rows[0];

    if (account.locked_until && new Date(account.locked_until) > new Date()) {
      const minutesLeft = Math.ceil((new Date(account.locked_until) - new Date()) / 60000);
      return res.status(429).json({
        error: `Ko'p noto'g'ri urinish sabab hisob vaqtincha bloklandi. ${minutesLeft} daqiqadan so'ng qayta urining.`,
      });
    }

    const passwordMatches = account.password_hash && await bcrypt.compare(password, account.password_hash);
    if (!passwordMatches) {
      const attempts = (account.failed_login_attempts || 0) + 1;
      const shouldLock = attempts >= MAX_FAILED_ATTEMPTS;
      await pool.query(
        `UPDATE ${table} SET failed_login_attempts = $1,
           locked_until = ${shouldLock ? `NOW() + INTERVAL '${LOCKOUT_MINUTES} minutes'` : 'locked_until'}
         WHERE id = $2`,
        [shouldLock ? 0 : attempts, account.id]
      );
      return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    }

    await pool.query(`UPDATE ${table} SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`, [account.id]);
    const token = signToken({ id: account.id, role, phone: phone_number });
    res.json({ success: true, token });
  } catch (err) {
    next(err);
  }
}

// ================================================================
// 5. KURYER AVTOMATIK TAQSIMLASH
// ================================================================
const OFFER_TIMEOUT_MS = 20 * 1000;
const activeOffers = new Map();

async function findNearestCourier(lat, lng, excludeIds = []) {
  const { rows } = await pool.query(
    `SELECT id, full_name,
            (6371 * acos(
              LEAST(1, GREATEST(-1,
                cos(radians($1)) * cos(radians(current_lat)) * cos(radians(current_lng) - radians($2))
                + sin(radians($1)) * sin(radians(current_lat))
              ))
            )) AS distance_km
     FROM couriers
     WHERE is_online = TRUE AND is_verified = TRUE
       AND current_lat IS NOT NULL AND current_lng IS NOT NULL
       AND NOT (id = ANY($3::bigint[]))
     ORDER BY distance_km ASC LIMIT 1`,
    [lat, lng, excludeIds]
  );
  return rows[0] || null;
}

async function assignCourierToOrder(orderId, io) {
  const { rows } = await pool.query(
    `SELECT o.id, o.offered_courier_ids, o.courier_id, o.partner_id,
            p.latitude, p.longitude, p.business_name, p.address_text AS partner_address,
            ua.latitude AS dropoff_lat, ua.longitude AS dropoff_lng, ua.address_text AS dropoff_address
     FROM orders o
     JOIN partners p ON p.id = o.partner_id
     LEFT JOIN user_addresses ua ON ua.id = o.delivery_address_id
     WHERE o.id = $1`,
    [orderId]
  );
  const order = rows[0];
  if (!order || order.courier_id) return;
  if (order.latitude == null || order.longitude == null) {
    console.warn(`[Taqsimlash] Buyurtma ${orderId}: restoran koordinatasi yo'q, taqsimlash to'xtatildi`);
    return;
  }

  const excludeIds = order.offered_courier_ids || [];
  const candidate = await findNearestCourier(order.latitude, order.longitude, excludeIds);

  if (!candidate) {
    io.to(`partner:${order.partner_id}`).emit('courier:none-available', { orderId });
    console.warn(`[Taqsimlash] Buyurtma ${orderId} uchun mos kuryer topilmadi`);
    return;
  }

  await pool.query(`UPDATE orders SET offered_courier_ids = array_append(offered_courier_ids, $1) WHERE id = $2`, [candidate.id, orderId]);

  io.to(`courier:${candidate.id}`).emit('courier:new-order', {
    orderId,
    restaurantName: order.business_name,
    distanceKm: Number(candidate.distance_km).toFixed(1),
    expiresInSeconds: OFFER_TIMEOUT_MS / 1000,
    pickup: { lat: order.latitude, lng: order.longitude, address: order.partner_address },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng, address: order.dropoff_address },
  });

  console.log(`[Taqsimlash] Buyurtma ${orderId} -> kuryer ${candidate.id} (${candidate.distance_km.toFixed(1)} km)`);

  clearTimeout(activeOffers.get(orderId));
  const timeoutHandle = setTimeout(async () => {
    const { rows: check } = await pool.query(`SELECT courier_id FROM orders WHERE id = $1`, [orderId]);
    if (check[0] && !check[0].courier_id) {
      console.log(`[Taqsimlash] Kuryer ${candidate.id} javob bermadi, keyingisiga o'tilmoqda`);
      assignCourierToOrder(orderId, io);
    }
  }, OFFER_TIMEOUT_MS);
  activeOffers.set(orderId, timeoutHandle);
}

async function handleCourierRejection(orderId, io) {
  clearTimeout(activeOffers.get(orderId));
  activeOffers.delete(orderId);
  await assignCourierToOrder(orderId, io);
}

// ================================================================
// 6. BUYURTMALAR
// ================================================================
async function priceItems(client, items) {
  const itemIds = items.map((i) => i.menu_item_id);
  const { rows: menuRows } = await client.query(
    `SELECT id, name, price, stock_quantity FROM menu_items WHERE id = ANY($1) AND is_available = TRUE`,
    [itemIds]
  );
  if (menuRows.length !== items.length) {
    throw Object.assign(new Error('Ba\'zi mahsulotlar mavjud emas'), { status: 400 });
  }
  const priceMap = new Map(menuRows.map((r) => [r.id, r]));
  let subtotal = 0;
  for (const item of items) {
    const menuItem = priceMap.get(item.menu_item_id);
    if (menuItem.stock_quantity !== null && menuItem.stock_quantity < item.quantity) {
      throw Object.assign(new Error(`"${menuItem.name}" dan omborda yetarli miqdor yo'q (bor: ${menuItem.stock_quantity})`), { status: 400 });
    }
    subtotal += Number(menuItem.price) * item.quantity;
  }
  return { priceMap, subtotal };
}

async function insertOrderItemsAndDeductStock(client, orderId, items, priceMap) {
  for (const item of items) {
    const menuItem = priceMap.get(item.menu_item_id);
    await client.query(
      `INSERT INTO order_items (order_id, menu_item_id, item_name, unit_price, quantity) VALUES ($1, $2, $3, $4, $5)`,
      [orderId, item.menu_item_id, menuItem.name, menuItem.price, item.quantity]
    );
    if (menuItem.stock_quantity !== null) {
      await client.query(`UPDATE menu_items SET stock_quantity = stock_quantity - $1 WHERE id = $2`, [item.quantity, item.menu_item_id]);
    }
  }
}

async function createOrder(req, res, next) {
  const client = await pool.connect();
  try {
    const userId = req.user.id;
    const { partner_id, delivery_address_id, items } = req.body;
    const payment_method = 'cash';
    if (!items || items.length === 0) return res.status(400).json({ error: 'Savat bo\'sh' });

    await client.query('BEGIN');
    const { priceMap, subtotal } = await priceItems(client, items);
    const deliveryFee = 15000;
    const total = subtotal + deliveryFee;

    const { rows: partnerRows } = await client.query(`SELECT commission_rate FROM partners WHERE id = $1`, [partner_id]);
    const commissionRate = partnerRows[0]?.commission_rate || 10;
    const partnerCommission = (subtotal * commissionRate) / 100;

    const { rows: orderRows } = await client.query(
      `INSERT INTO orders (user_id, partner_id, delivery_address_id, status, subtotal, delivery_fee, total_amount, payment_method, partner_commission, source)
       VALUES ($1, $2, $3, 'created', $4, $5, $6, $7, $8, 'app') RETURNING id`,
      [userId, partner_id, delivery_address_id, subtotal, deliveryFee, total, payment_method, partnerCommission]
    );
    const orderId = orderRows[0].id;
    await insertOrderItemsAndDeductStock(client, orderId, items, priceMap);
    await client.query('COMMIT');

    req.io.to(`partner:${partner_id}`).emit('order:new', { orderId, subtotal, total });
    res.status(201).json({ success: true, orderId, total });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
}

async function createManualOrder(req, res, next) {
  const client = await pool.connect();
  try {
    const partnerId = req.user.id;
    const { customer_name, customer_phone, manual_address_text, items } = req.body;
    if (!items || items.length === 0) return res.status(400).json({ error: 'Mahsulotlar tanlanmagan' });
    if (!customer_name) return res.status(400).json({ error: 'Mijoz ismi kiritilishi kerak' });

    await client.query('BEGIN');
    const { priceMap, subtotal } = await priceItems(client, items);
    const deliveryFee = 15000;
    const total = subtotal + deliveryFee;

    const { rows: partnerRows } = await client.query(`SELECT commission_rate FROM partners WHERE id = $1`, [partnerId]);
    const commissionRate = partnerRows[0]?.commission_rate || 10;
    const partnerCommission = (subtotal * commissionRate) / 100;

    const { rows: orderRows } = await client.query(
      `INSERT INTO orders (partner_id, customer_name, customer_phone, manual_address_text, status, subtotal, delivery_fee, total_amount, payment_method, partner_commission, source, accepted_at)
       VALUES ($1, $2, $3, $4, 'accepted_by_partner', $5, $6, $7, 'cash', $8, 'partner_manual', NOW()) RETURNING id`,
      [partnerId, customer_name, customer_phone || null, manual_address_text || null, subtotal, deliveryFee, total, partnerCommission]
    );
    const orderId = orderRows[0].id;
    await insertOrderItemsAndDeductStock(client, orderId, items, priceMap);
    await client.query('COMMIT');
    res.status(201).json({ success: true, orderId, total });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
}

async function updateOrderItems(req, res, next) {
  const client = await pool.connect();
  try {
    const partnerId = req.user.id;
    const { id } = req.params;
    const { items } = req.body;
    if (!items || items.length === 0) return res.status(400).json({ error: 'Mahsulotlar tanlanmagan' });

    await client.query('BEGIN');
    const { rows: orderRows } = await client.query(`SELECT * FROM orders WHERE id = $1 AND partner_id = $2 FOR UPDATE`, [id, partnerId]);
    const order = orderRows[0];
    if (!order) throw Object.assign(new Error('Buyurtma topilmadi'), { status: 404 });
    if (!['created', 'accepted_by_partner', 'preparing'].includes(order.status)) {
      throw Object.assign(new Error('Buyurtma "tayyor" belgilangandan keyin tarkibini o\'zgartirib bo\'lmaydi'), { status: 400 });
    }

    const { rows: oldItems } = await client.query(`SELECT menu_item_id, quantity FROM order_items WHERE order_id = $1`, [id]);
    for (const oldItem of oldItems) {
      await client.query(`UPDATE menu_items SET stock_quantity = stock_quantity + $1 WHERE id = $2 AND stock_quantity IS NOT NULL`, [oldItem.quantity, oldItem.menu_item_id]);
    }
    await client.query(`DELETE FROM order_items WHERE order_id = $1`, [id]);

    const { priceMap, subtotal } = await priceItems(client, items);
    const total = subtotal + Number(order.delivery_fee);
    const commissionRate = (Number(order.partner_commission) / (Number(order.subtotal) || 1)) * 100 || 10;
    const partnerCommission = (subtotal * commissionRate) / 100;

    await client.query(`UPDATE orders SET subtotal = $1, total_amount = $2, partner_commission = $3 WHERE id = $4`, [subtotal, total, partnerCommission, id]);
    await insertOrderItemsAndDeductStock(client, id, items, priceMap);
    await client.query('COMMIT');

    req.io.to(`order:${id}`).emit('order:items-updated', { orderId: id, subtotal, total });
    res.json({ success: true, subtotal, total });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
}

async function getOrder(req, res, next) {
  try {
    const { id } = req.params;
    const { rows } = await pool.query(
      `SELECT o.*, json_agg(oi.*) AS items FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id WHERE o.id = $1 GROUP BY o.id`,
      [id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Buyurtma topilmadi' });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
}

async function updateOrderStatus(req, res, next) {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { status } = req.body;
    const timestampColumn = { accepted_by_partner: 'accepted_at', ready: 'ready_at', picked_up: 'picked_up_at', delivered: 'delivered_at' }[status];

    await client.query('BEGIN');
    const query = timestampColumn
      ? `UPDATE orders SET status = $1, ${timestampColumn} = NOW() WHERE id = $2 RETURNING *`
      : `UPDATE orders SET status = $1 WHERE id = $2 RETURNING *`;
    const { rows } = await client.query(query, [status, id]);
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Buyurtma topilmadi' });
    }
    const order = rows[0];

    if (status === 'delivered') {
      if (order.partner_id && order.partner_commission) {
        await client.query(`UPDATE partners SET balance = balance + $1 WHERE id = $2`, [order.partner_commission, order.partner_id]);
      }
      if (order.courier_id) {
        const { rows: courierRows } = await client.query(`SELECT commission_rate FROM couriers WHERE id = $1`, [order.courier_id]);
        const courierCommissionRate = courierRows[0]?.commission_rate ?? 10;
        const courierCommission = (Number(order.delivery_fee) * courierCommissionRate) / 100;
        await client.query(`UPDATE orders SET courier_commission = $1 WHERE id = $2`, [courierCommission, id]);
        await client.query(`UPDATE couriers SET balance = balance + $1 WHERE id = $2`, [courierCommission, order.courier_id]);
      }
    }

    await client.query('COMMIT');
    req.io.to(`order:${id}`).emit('order:status', { orderId: id, status });
    if (status === 'ready') {
      assignCourierToOrder(id, req.io).catch((err) => console.error('[Taqsimlash] Xato:', err));
    }
    res.json({ success: true, order });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
}

// ================================================================
// 7. ROUTER'LAR
// ================================================================
const authRouter = express.Router();
authRouter.post('/register', registerClient);
authRouter.post('/register-courier', upload.fields([
  { name: 'id_document_photo', maxCount: 1 }, { name: 'selfie_photo', maxCount: 1 },
  { name: 'driver_license_photo', maxCount: 1 }, { name: 'vehicle_photo', maxCount: 1 },
]), registerCourier);
authRouter.post('/register-partner', upload.fields([
  { name: 'owner_passport_photo', maxCount: 1 }, { name: 'business_license_photo', maxCount: 1 }, { name: 'storefront_photo', maxCount: 1 },
]), registerPartner);
authRouter.post('/login', login);

const clientRouter = express.Router();
clientRouter.use(authenticate, requireRole('user'));
clientRouter.get('/me', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT id, phone_number, full_name, region, district FROM users WHERE id = $1`, [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Topilmadi' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});
clientRouter.patch('/me', async (req, res, next) => {
  try {
    const { full_name } = req.body;
    if (!full_name) return res.status(400).json({ error: 'full_name majburiy' });
    const { rows } = await pool.query(`UPDATE users SET full_name = $1 WHERE id = $2 RETURNING id, phone_number, full_name`, [full_name, req.user.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
clientRouter.get('/partners', async (req, res, next) => {
  try {
    const { region, district } = req.query;
    const { rows } = await pool.query(
      `SELECT id, business_name, business_type, logo_url, rating FROM partners WHERE is_active = TRUE AND is_open = TRUE AND region = $1 AND district = $2`,
      [region, district]
    );
    res.json(rows);
  } catch (err) { next(err); }
});
clientRouter.get('/partners/:id/menu', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT mi.*, mc.name AS category_name FROM menu_items mi LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.partner_id = $1 AND mi.is_available = TRUE ORDER BY mc.sort_order, mi.name`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});
clientRouter.get('/addresses', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM user_addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`, [req.user.id]);
    res.json(rows);
  } catch (err) { next(err); }
});
clientRouter.post('/addresses', async (req, res, next) => {
  try {
    const { title, address_text, latitude, longitude } = req.body;
    if (!address_text) return res.status(400).json({ error: 'address_text majburiy' });
    const { rows } = await pool.query(
      `INSERT INTO user_addresses (user_id, title, address_text, latitude, longitude) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [req.user.id, title || 'Manzil', address_text, latitude || null, longitude || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});
clientRouter.delete('/addresses/:id', async (req, res, next) => {
  try {
    await pool.query(`DELETE FROM user_addresses WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
    res.json({ success: true });
  } catch (err) { next(err); }
});
clientRouter.get('/orders', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.status, o.total_amount, o.created_at, p.business_name AS partner_name
       FROM orders o LEFT JOIN partners p ON p.id = o.partner_id WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});
clientRouter.post('/orders', createOrder);
clientRouter.get('/orders/:id', getOrder);

const courierRouter = express.Router();
courierRouter.use(authenticate, requireRole('courier'));
courierRouter.get('/me', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM couriers WHERE id = $1`, [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Topilmadi' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});
courierRouter.post('/profile', upload.fields([
  { name: 'id_document_photo', maxCount: 1 }, { name: 'selfie_photo', maxCount: 1 },
  { name: 'driver_license_photo', maxCount: 1 }, { name: 'vehicle_photo', maxCount: 1 },
]), async (req, res, next) => {
  try {
    const { full_name, birth_date, vehicle_type, region, district, id_document_number, driver_license_number, vehicle_plate_number } = req.body;
    if (!full_name || !vehicle_type || !id_document_number) return res.status(400).json({ error: 'full_name, vehicle_type va id_document_number majburiy' });
    if (['moto', 'car'].includes(vehicle_type) && !driver_license_number) return res.status(400).json({ error: 'Moto/avto kuryer uchun haydovchilik guvohnomasi raqami majburiy' });

    const fileUrl = (field) => req.files?.[field]?.[0] ? `/uploads/${req.files[field][0].filename}` : null;
    const { rows: settingsRows } = await pool.query(`SELECT auto_approve_couriers FROM platform_settings WHERE id = 1`);
    const autoApprove = settingsRows[0]?.auto_approve_couriers || false;

    const { rows } = await pool.query(
      `UPDATE couriers SET full_name=$1, birth_date=$2, vehicle_type=$3, region=$4, district=$5, id_document_number=$6,
         id_document_photo_url=COALESCE($7,id_document_photo_url), selfie_photo_url=COALESCE($8,selfie_photo_url),
         driver_license_number=$9, driver_license_photo_url=COALESCE($10,driver_license_photo_url),
         vehicle_plate_number=$11, vehicle_photo_url=COALESCE($12,vehicle_photo_url),
         verification_status=$13, is_verified=$14, rejection_reason=NULL WHERE id=$15 RETURNING *`,
      [full_name, birth_date || null, vehicle_type, region || null, district || null, id_document_number,
       fileUrl('id_document_photo'), fileUrl('selfie_photo'), driver_license_number || null, fileUrl('driver_license_photo'),
       vehicle_plate_number || null, fileUrl('vehicle_photo'), autoApprove ? 'approved' : 'pending', autoApprove, req.user.id]
    );
    res.json({ success: true, courier: rows[0] });
  } catch (err) { next(err); }
});
courierRouter.get('/balance', async (req, res, next) => {
  try {
    const { rows: courierRows } = await pool.query(`SELECT balance, commission_rate FROM couriers WHERE id = $1`, [req.user.id]);
    const { rows: orders } = await pool.query(
      `SELECT id, delivery_fee, courier_commission, delivered_at FROM orders WHERE courier_id = $1 AND status = 'delivered' ORDER BY delivered_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json({ balance: courierRows[0]?.balance ?? 0, commission_rate: courierRows[0]?.commission_rate ?? 0, orders });
  } catch (err) { next(err); }
});
courierRouter.patch('/status', async (req, res, next) => {
  try {
    await pool.query(`UPDATE couriers SET is_online = $1 WHERE id = $2`, [req.body.is_online, req.user.id]);
    res.json({ success: true });
  } catch (err) { next(err); }
});
courierRouter.patch('/location', async (req, res, next) => {
  try {
    const { latitude, longitude, order_id } = req.body;
    await pool.query(`UPDATE couriers SET current_lat=$1, current_lng=$2, location_updated_at=NOW() WHERE id=$3`, [latitude, longitude, req.user.id]);
    if (order_id) {
      await pool.query(`INSERT INTO courier_location_history (courier_id, order_id, latitude, longitude) VALUES ($1,$2,$3,$4)`, [req.user.id, order_id, latitude, longitude]);
      req.io.to(`order:${order_id}`).emit('courier:location', { latitude, longitude });
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});
courierRouter.post('/orders/:id/accept', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE orders SET courier_id=$1, status='courier_assigned' WHERE id=$2 AND courier_id IS NULL RETURNING *`, [req.user.id, req.params.id]);
    if (rows.length === 0) return res.status(409).json({ error: 'Buyurtma allaqachon boshqa kuryerga tayinlangan' });
    req.io.to(`order:${req.params.id}`).emit('order:status', { status: 'courier_assigned' });
    res.json({ success: true, order: rows[0] });
  } catch (err) { next(err); }
});
courierRouter.post('/orders/:id/reject', async (req, res, next) => {
  try {
    await handleCourierRejection(req.params.id, req.io);
    res.json({ success: true });
  } catch (err) { next(err); }
});
courierRouter.post('/orders/:id/picked-up', (req, res, next) => { req.body.status = 'picked_up'; updateOrderStatus(req, res, next); });
courierRouter.post('/orders/:id/delivered', (req, res, next) => { req.body.status = 'delivered'; updateOrderStatus(req, res, next); });
courierRouter.get('/orders/:id', getOrder);

const partnerRouter = express.Router();
partnerRouter.use(authenticate, requireRole('partner'));
partnerRouter.get('/me', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM partners WHERE id = $1`, [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Topilmadi' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});
partnerRouter.post('/profile', upload.fields([
  { name: 'owner_passport_photo', maxCount: 1 }, { name: 'business_license_photo', maxCount: 1 }, { name: 'storefront_photo', maxCount: 1 },
]), async (req, res, next) => {
  try {
    const { business_name, business_type, region, district, address_text, owner_full_name, owner_passport_number, business_license_number } = req.body;
    if (!business_name || !business_type || !owner_full_name || !owner_passport_number || !business_license_number) {
      return res.status(400).json({ error: 'business_name, business_type, owner_full_name, owner_passport_number, business_license_number majburiy' });
    }
    const fileUrl = (field) => req.files?.[field]?.[0] ? `/uploads/${req.files[field][0].filename}` : null;
    const { rows: settingsRows } = await pool.query(`SELECT auto_approve_partners FROM platform_settings WHERE id = 1`);
    const autoApprove = settingsRows[0]?.auto_approve_partners || false;

    const { rows } = await pool.query(
      `UPDATE partners SET business_name=$1, business_type=$2, region=$3, district=$4, address_text=$5,
         owner_full_name=$6, owner_passport_number=$7, owner_passport_photo_url=COALESCE($8,owner_passport_photo_url),
         business_license_number=$9, business_license_photo_url=COALESCE($10,business_license_photo_url),
         storefront_photo_url=COALESCE($11,storefront_photo_url), verification_status=$12, is_active=$13, rejection_reason=NULL
       WHERE id=$14 RETURNING *`,
      [business_name, business_type, region || null, district || null, address_text || null, owner_full_name, owner_passport_number,
       fileUrl('owner_passport_photo'), business_license_number, fileUrl('business_license_photo'), fileUrl('storefront_photo'),
       autoApprove ? 'approved' : 'pending', autoApprove, req.user.id]
    );
    res.json({ success: true, partner: rows[0] });
  } catch (err) { next(err); }
});
partnerRouter.patch('/shift', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE partners SET is_open = $1 WHERE id = $2 RETURNING is_open`, [req.body.is_open, req.user.id]);
    res.json({ success: true, is_open: rows[0]?.is_open });
  } catch (err) { next(err); }
});
partnerRouter.post('/upload-image', upload.single('image'), (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Rasm topilmadi' });
    res.json({ url: `/uploads/${req.file.filename}` });
  } catch (err) { next(err); }
});
partnerRouter.get('/menu', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM menu_items WHERE partner_id = $1 ORDER BY created_at DESC`, [req.user.id]);
    res.json(rows);
  } catch (err) { next(err); }
});
partnerRouter.post('/menu-items', async (req, res, next) => {
  try {
    const { name, description, price, category_id, prep_time_min, image_url, stock_quantity, size_label } = req.body;
    if (!name || price == null) return res.status(400).json({ error: 'name va price majburiy' });
    const { rows } = await pool.query(
      `INSERT INTO menu_items (partner_id, category_id, name, description, price, prep_time_min, image_url, stock_quantity, size_label)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [req.user.id, category_id || null, name, description || null, price, prep_time_min || 15, image_url || null, stock_quantity ?? null, size_label || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});
partnerRouter.patch('/menu-items/:id', async (req, res, next) => {
  try {
    const { name, description, price, is_available, image_url, stock_quantity, size_label } = req.body;
    const { rows } = await pool.query(
      `UPDATE menu_items SET name=COALESCE($1,name), description=COALESCE($2,description), price=COALESCE($3,price),
         is_available=COALESCE($4,is_available), image_url=COALESCE($5,image_url), stock_quantity=COALESCE($6,stock_quantity),
         size_label=COALESCE($7,size_label) WHERE id=$8 AND partner_id=$9 RETURNING *`,
      [name, description, price, is_available, image_url, stock_quantity, size_label, req.params.id, req.user.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Mahsulot topilmadi' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});
partnerRouter.delete('/menu-items/:id', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`DELETE FROM menu_items WHERE id = $1 AND partner_id = $2 RETURNING id`, [req.params.id, req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Mahsulot topilmadi' });
    res.json({ success: true });
  } catch (err) { next(err); }
});
partnerRouter.get('/balance', async (req, res, next) => {
  try {
    const { rows: partnerRows } = await pool.query(`SELECT balance, commission_rate FROM partners WHERE id = $1`, [req.user.id]);
    const { rows: orders } = await pool.query(
      `SELECT id, total_amount, partner_commission, delivered_at FROM orders WHERE partner_id = $1 AND status = 'delivered' ORDER BY delivered_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json({ balance: partnerRows[0]?.balance ?? 0, commission_rate: partnerRows[0]?.commission_rate ?? 0, orders });
  } catch (err) { next(err); }
});
partnerRouter.get('/orders', async (req, res, next) => {
  try {
    const { status } = req.query;
    const { rows } = await pool.query(
      `SELECT o.*, COALESCE(json_agg(oi.*) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
       FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
       WHERE o.partner_id = $1 AND ($2::text IS NULL OR o.status = $2) GROUP BY o.id ORDER BY o.created_at DESC`,
      [req.user.id, status || null]
    );
    res.json(rows);
  } catch (err) { next(err); }
});
partnerRouter.post('/orders', createManualOrder);
partnerRouter.patch('/orders/:id/items', updateOrderItems);
partnerRouter.patch('/orders/:id/accept', (req, res, next) => { req.body.status = 'accepted_by_partner'; updateOrderStatus(req, res, next); });
partnerRouter.patch('/orders/:id/preparing', (req, res, next) => { req.body.status = 'preparing'; updateOrderStatus(req, res, next); });
partnerRouter.patch('/orders/:id/ready', (req, res, next) => { req.body.status = 'ready'; updateOrderStatus(req, res, next); });

const adminRouter = express.Router();
adminRouter.use(authenticate, requireRole('admin'));
adminRouter.get('/settings', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM platform_settings WHERE id = 1`);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.patch('/settings', async (req, res, next) => {
  try {
    const { auto_approve_couriers, auto_approve_partners } = req.body;
    const { rows } = await pool.query(
      `UPDATE platform_settings SET auto_approve_couriers=COALESCE($1,auto_approve_couriers),
         auto_approve_partners=COALESCE($2,auto_approve_partners), updated_at=NOW() WHERE id=1 RETURNING *`,
      [auto_approve_couriers, auto_approve_partners]
    );
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.get('/pending-count', async (req, res, next) => {
  try {
    const { rows: c } = await pool.query(`SELECT COUNT(*) FROM couriers WHERE verification_status = 'pending'`);
    const { rows: p } = await pool.query(`SELECT COUNT(*) FROM partners WHERE verification_status = 'pending'`);
    res.json({ couriers: Number(c[0].count), partners: Number(p[0].count) });
  } catch (err) { next(err); }
});
adminRouter.get('/users', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT id, phone_number, full_name, region, created_at FROM users ORDER BY created_at DESC LIMIT 200`);
    res.json(rows);
  } catch (err) { next(err); }
});
adminRouter.get('/couriers', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM couriers ORDER BY created_at DESC LIMIT 200`);
    res.json(rows);
  } catch (err) { next(err); }
});
adminRouter.patch('/couriers/:id/verify', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE couriers SET verification_status='approved', is_verified=TRUE, rejection_reason=NULL WHERE id=$1 RETURNING *`, [req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.patch('/couriers/:id/reject', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE couriers SET verification_status='rejected', is_verified=FALSE, rejection_reason=$1 WHERE id=$2 RETURNING *`, [req.body.reason || 'Sabab ko\'rsatilmagan', req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.patch('/couriers/:id/commission', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE couriers SET commission_rate = $1 WHERE id = $2 RETURNING *`, [req.body.commission_rate, req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.get('/partners', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM partners ORDER BY created_at DESC LIMIT 200`);
    res.json(rows);
  } catch (err) { next(err); }
});
adminRouter.patch('/partners/:id/verify', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE partners SET verification_status='approved', is_active=TRUE, rejection_reason=NULL WHERE id=$1 RETURNING *`, [req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.patch('/partners/:id/reject', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE partners SET verification_status='rejected', is_active=FALSE, rejection_reason=$1 WHERE id=$2 RETURNING *`, [req.body.reason || 'Sabab ko\'rsatilmagan', req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.patch('/partners/:id/commission', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE partners SET commission_rate = $1 WHERE id = $2 RETURNING *`, [req.body.commission_rate, req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});
adminRouter.get('/orders', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT o.id, o.total_amount, o.status, o.created_at, u.full_name AS user_name, p.business_name AS partner_name, c.full_name AS courier_name
      FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN partners p ON p.id=o.partner_id LEFT JOIN couriers c ON c.id=o.courier_id
      ORDER BY o.created_at DESC LIMIT 200`);
    res.json(rows);
  } catch (err) { next(err); }
});
adminRouter.get('/analytics/overview', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT COUNT(*) AS total_orders, COALESCE(SUM(total_amount) FILTER (WHERE status='delivered'),0) AS total_revenue,
             COUNT(*) FILTER (WHERE status='delivered') AS completed_orders, COUNT(*) FILTER (WHERE status='cancelled') AS cancelled_orders
      FROM orders`);
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// ================================================================
// 8. REAL-TIME (Socket.io)
// ================================================================
function initSockets(io) {
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Token kerak'));
    try {
      socket.user = jwt.verify(token, process.env.JWT_SECRET);
      next();
    } catch (err) {
      next(new Error('Token yaroqsiz'));
    }
  });

  io.on('connection', (socket) => {
    const { id, role } = socket.user;
    console.log(`[Socket] ulandi: role=${role} id=${id}`);
    if (role === 'partner') socket.join(`partner:${id}`);
    if (role === 'courier') socket.join(`courier:${id}`);
    socket.on('order:subscribe', (orderId) => socket.join(`order:${orderId}`));
    socket.on('region:subscribe', (regionName) => socket.join(`region:${regionName}`));
    socket.on('disconnect', () => console.log(`[Socket] uzildi: role=${role} id=${id}`));
  });
}

// ================================================================
// 9. SERVER
// ================================================================
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
app.use((req, res, next) => { req.io = io; next(); });

app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.use('/uploads', express.static(uploadDir));

app.use('/api/v1/auth', authRouter);
app.use('/api/v1/client', clientRouter);
app.use('/api/v1/courier', courierRouter);
app.use('/api/v1/partner', partnerRouter);
app.use('/api/v1/admin', adminRouter);

app.use(errorHandler);
initSockets(io);

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => console.log(`Delivery backend ${PORT}-portda ishga tushdi`));
