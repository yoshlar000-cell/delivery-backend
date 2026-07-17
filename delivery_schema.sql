-- ============================================================
-- "DELIVERY" LOYIHASI — PostgreSQL Ma'lumotlar Bazasi Sxemasi
-- ============================================================

-- ============ 0. AUTENTIFIKATSIYA ============
-- Telefon raqam = login, parol = doimiy parol (SMS kod yoki Telegram bot shart emas).
-- Har bir rol jadvalida (users/couriers/partners) o'z password_hash ustuni bor.

-- ============ 0.1 PLATFORMA SOZLAMALARI ============
-- Yagona qator: admin panelidagi "Avtomatik tasdiqlash" tugmalari shu yerga yoziladi.
-- TRUE bo'lsa — kuryer/hamkor ro'yxatdan o'tishi bilanoq (tekshiruvsiz) tasdiqlangan hisoblanadi.
-- FALSE bo'lsa — admin panelda qo'lda ko'rib chiqib tasdiqlash/rad etish kerak.
CREATE TABLE platform_settings (
    id                       SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- faqat bitta qator bo'lishini ta'minlaydi
    auto_approve_couriers    BOOLEAN DEFAULT FALSE,
    auto_approve_partners    BOOLEAN DEFAULT FALSE,
    updated_at               TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO platform_settings (id) VALUES (1);

-- ============ 1. FOYDALANUVCHILAR (Mijozlar) ============
CREATE TABLE users (
    id              BIGSERIAL PRIMARY KEY,
    phone_number    VARCHAR(20) UNIQUE NOT NULL,
    full_name       VARCHAR(255),
    password_hash   TEXT,
    failed_login_attempts SMALLINT DEFAULT 0,
    locked_until    TIMESTAMPTZ,
    region          VARCHAR(100),
    district        VARCHAR(100),
    is_verified     BOOLEAN DEFAULT FALSE,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE user_addresses (
    id              BIGSERIAL PRIMARY KEY,
    user_id         BIGINT REFERENCES users(id) ON DELETE CASCADE,
    title           VARCHAR(100),          -- "Uy", "Ish" va h.k.
    address_text    TEXT NOT NULL,
    latitude        DOUBLE PRECISION,      -- GPS aniqlanmasa NULL (faqat matn manzil bilan ham saqlanishi mumkin)
    longitude       DOUBLE PRECISION,
    is_default      BOOLEAN DEFAULT FALSE,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============ 2. KURYERLAR ============
CREATE TABLE couriers (
    id              BIGSERIAL PRIMARY KEY,
    phone_number    VARCHAR(20) UNIQUE NOT NULL,
    full_name       VARCHAR(255),
    password_hash   TEXT,
    failed_login_attempts SMALLINT DEFAULT 0,
    locked_until    TIMESTAMPTZ,
    vehicle_type    VARCHAR(20) CHECK (vehicle_type IN ('foot','bicycle','moto','car')),
    region          VARCHAR(100),
    district        VARCHAR(100),
    is_online       BOOLEAN DEFAULT FALSE,

    -- Hujjatlar (ro'yxatdan o'tishda to'ldiriladi)
    birth_date              DATE,
    id_document_number      VARCHAR(50),   -- pasport / ID karta raqami
    id_document_photo_url   TEXT,
    selfie_photo_url        TEXT,
    driver_license_number   VARCHAR(50),   -- faqat moto/avto uchun
    driver_license_photo_url TEXT,
    vehicle_plate_number    VARCHAR(20),   -- faqat moto/avto uchun
    vehicle_photo_url       TEXT,

    -- Tasdiqlash holati
    verification_status     VARCHAR(20) DEFAULT 'pending'
                             CHECK (verification_status IN ('pending','approved','rejected')),
    rejection_reason         TEXT,
    is_verified     BOOLEAN DEFAULT FALSE,   -- verification_status='approved' bilan sinxron

    rating          NUMERIC(2,1) DEFAULT 5.0,
    balance         NUMERIC(12,2) DEFAULT 0,
    commission_rate NUMERIC(4,2) DEFAULT 10.00,   -- admin har bir kuryer uchun alohida belgilaydi (masalan 0%, 5%, 10%)
    current_lat     DOUBLE PRECISION,
    current_lng     DOUBLE PRECISION,
    location_updated_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============ 3. RESTORAN / DO'KON (Hamkorlar) ============
CREATE TABLE partners (
    id              BIGSERIAL PRIMARY KEY,
    owner_phone     VARCHAR(20) UNIQUE NOT NULL,
    password_hash   TEXT,
    failed_login_attempts SMALLINT DEFAULT 0,
    locked_until    TIMESTAMPTZ,
    business_name   VARCHAR(255) NOT NULL,
    business_type   VARCHAR(20) CHECK (business_type IN ('restaurant','shop','pharmacy','other')),
    region          VARCHAR(100),
    district        VARCHAR(100),
    address_text    TEXT,
    latitude        DOUBLE PRECISION,
    longitude       DOUBLE PRECISION,
    logo_url        TEXT,

    -- Hujjatlar (ro'yxatdan o'tishda to'ldiriladi)
    owner_full_name             VARCHAR(255),
    owner_passport_number       VARCHAR(50),
    owner_passport_photo_url    TEXT,
    business_license_number     VARCHAR(50),   -- STIR yoki faoliyat litsenziyasi raqami
    business_license_photo_url  TEXT,
    storefront_photo_url        TEXT,          -- do'kon/restoran tashqi ko'rinishi (ixtiyoriy)

    -- Tasdiqlash holati
    verification_status         VARCHAR(20) DEFAULT 'pending'
                                 CHECK (verification_status IN ('pending','approved','rejected')),
    rejection_reason             TEXT,
    is_active       BOOLEAN DEFAULT FALSE,        -- verification_status='approved' bilan sinxron
    is_open         BOOLEAN DEFAULT FALSE,        -- hozir ishlayaptimi (smena holati)
    commission_rate NUMERIC(4,2) DEFAULT 10.00,   -- admin har bir hamkor uchun alohida belgilaydi
    balance         NUMERIC(12,2) DEFAULT 0,       -- platformaga to'lanishi kerak bo'lgan xizmat haqi (naqd to'lovlar uchun)
    rating          NUMERIC(2,1) DEFAULT 5.0,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE menu_categories (
    id              BIGSERIAL PRIMARY KEY,
    partner_id      BIGINT REFERENCES partners(id) ON DELETE CASCADE,
    name            VARCHAR(100) NOT NULL,
    sort_order      INT DEFAULT 0
);

CREATE TABLE menu_items (
    id              BIGSERIAL PRIMARY KEY,
    partner_id      BIGINT REFERENCES partners(id) ON DELETE CASCADE,
    category_id     BIGINT REFERENCES menu_categories(id) ON DELETE SET NULL,
    name            VARCHAR(255) NOT NULL,
    description     TEXT,
    price           NUMERIC(10,2) NOT NULL,
    image_url       TEXT,
    is_available    BOOLEAN DEFAULT TRUE,
    prep_time_min   INT DEFAULT 15,             -- tayyorlash vaqti
    stock_quantity  INT,                        -- ombordagi miqdori (NULL = cheklanmagan, masalan restoran taomlari uchun)
    size_label      VARCHAR(50),                -- hajmi/o'lchami (masalan "0.5L", "300g", "L razmer")
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============ 4. BUYURTMALAR ============
CREATE TABLE orders (
    id                  BIGSERIAL PRIMARY KEY,
    user_id             BIGINT REFERENCES users(id),   -- ilova orqali kelgan buyurtmada to'ldiriladi
    partner_id          BIGINT REFERENCES partners(id),
    courier_id          BIGINT REFERENCES couriers(id),
    delivery_address_id BIGINT REFERENCES user_addresses(id),
    customer_name       VARCHAR(255),   -- hamkor qo'lda kiritgan buyurtmalar uchun (telefon orqali kelgan mijoz)
    customer_phone      VARCHAR(20),
    manual_address_text TEXT,           -- user_addresses'siz, qo'lda kiritilgan manzil
    source              VARCHAR(20) DEFAULT 'app' CHECK (source IN ('app','partner_manual')),
    status              VARCHAR(30) DEFAULT 'created'
                         CHECK (status IN (
                            'created','accepted_by_partner','preparing','ready',
                            'courier_assigned','picked_up','on_the_way',
                            'delivered','cancelled'
                         )),
    subtotal            NUMERIC(12,2) NOT NULL,
    delivery_fee        NUMERIC(12,2) DEFAULT 0,
    total_amount        NUMERIC(12,2) NOT NULL,
    payment_method      VARCHAR(20) DEFAULT 'cash' CHECK (payment_method IN ('cash')),
    payment_status      VARCHAR(20) DEFAULT 'pending' CHECK (payment_status IN ('pending','paid')),
    courier_commission  NUMERIC(12,2),
    partner_commission  NUMERIC(12,2),
    offered_courier_ids BIGINT[] DEFAULT '{}',   -- rad etgan/javob bermagan kuryerlar (qayta taklif qilinmasligi uchun)
    created_at          TIMESTAMPTZ DEFAULT NOW(),
    accepted_at         TIMESTAMPTZ,
    ready_at            TIMESTAMPTZ,
    picked_up_at        TIMESTAMPTZ,
    delivered_at        TIMESTAMPTZ,
    cancelled_reason    TEXT
);

CREATE TABLE order_items (
    id              BIGSERIAL PRIMARY KEY,
    order_id        BIGINT REFERENCES orders(id) ON DELETE CASCADE,
    menu_item_id    BIGINT REFERENCES menu_items(id),
    item_name       VARCHAR(255) NOT NULL,   -- narx/nom o'zgarsa ham tarix saqlanadi
    unit_price      NUMERIC(10,2) NOT NULL,
    quantity        INT NOT NULL DEFAULT 1,
    note            TEXT
);

-- ============ 5. REAL-TIME KURYER TRACKING (tarix) ============
CREATE TABLE courier_location_history (
    id              BIGSERIAL PRIMARY KEY,
    courier_id      BIGINT REFERENCES couriers(id) ON DELETE CASCADE,
    order_id        BIGINT REFERENCES orders(id) ON DELETE CASCADE,
    latitude        DOUBLE PRECISION NOT NULL,
    longitude       DOUBLE PRECISION NOT NULL,
    recorded_at     TIMESTAMPTZ DEFAULT NOW()
);

-- ============ 6. SHARHLAR / REYTINGLAR ============
CREATE TABLE reviews (
    id              BIGSERIAL PRIMARY KEY,
    order_id        BIGINT REFERENCES orders(id) ON DELETE CASCADE,
    user_id         BIGINT REFERENCES users(id),
    partner_rating  SMALLINT CHECK (partner_rating BETWEEN 1 AND 5),
    courier_rating  SMALLINT CHECK (courier_rating BETWEEN 1 AND 5),
    comment         TEXT,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============ 7. TO'LOV ============
-- Hozircha faqat naqd pul bilan to'lanadi (kuryer buyurtmani topshirishda naqd oladi).
-- Onlayn to'lov (Click/Payme) kerak bo'lganda shu yerga alohida jadval qo'shiladi.

-- ============ INDEXLAR (tezlik uchun) ============
CREATE INDEX idx_orders_user ON orders(user_id);
CREATE INDEX idx_orders_partner ON orders(partner_id);
CREATE INDEX idx_orders_courier ON orders(courier_id);
CREATE INDEX idx_orders_status ON orders(status);
CREATE INDEX idx_menu_items_partner ON menu_items(partner_id);
CREATE INDEX idx_couriers_online_region ON couriers(is_online, region, district);
CREATE INDEX idx_courier_location_history_order ON courier_location_history(order_id);
