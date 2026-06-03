const express = require('express');
const app = express();
const Database = require('better-sqlite3');
const path = require('path');

// --- 中介層設定 ---
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- 資料庫設定 ---
const db = new Database('contacts.db');

// --- 建立資料表 ---
db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    country_code TEXT NOT NULL DEFAULT '+886',
    phone TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '其他',
    note TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// --- 舊資料庫自動補欄位 ---
function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!columns.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('contacts', 'country_code', `TEXT NOT NULL DEFAULT '+886'`);
ensureColumn('contacts', 'category', `TEXT NOT NULL DEFAULT '其他'`);
ensureColumn('contacts', 'note', `TEXT DEFAULT ''`);
ensureColumn('contacts', 'updated_at', `DATETIME DEFAULT CURRENT_TIMESTAMP`);

// 同一個國碼 + 電話不可重複
try {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_country_phone 
    ON contacts(country_code, phone)
  `);
} catch (err) {
  console.warn('⚠️ 目前資料庫已有重複電話，暫時無法建立唯一索引。請先刪除重複資料。');
}

console.log('✅ 資料庫連線成功');

// --- 工具函式 ---
function normalizePhone(phone) {
  return String(phone || '').replace(/[\s-]/g, '').trim();
}

function validatePhone(countryCode, phone) {
  const p = normalizePhone(phone);

  // 台灣手機：09 開頭，總共 10 碼
  if (countryCode === '+886') {
    return /^09\d{8}$/.test(p);
  }

  // 其他國家：6~15 位數字
  return /^\d{6,15}$/.test(p);
}

function contactExists(id) {
  return db.prepare('SELECT id FROM contacts WHERE id = ?').get(id);
}

// GET /contacts → 查詢資料，可搭配搜尋與篩選
// 範例：/contacts?keyword=林&country_code=+886&category=朋友
app.get('/contacts', (req, res) => {
  const { keyword = '', country_code = '', category = '' } = req.query;

  const conditions = [];
  const params = [];

  if (keyword.trim()) {
    conditions.push('(name LIKE ? OR phone LIKE ? OR note LIKE ?)');
    params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`);
  }

  if (country_code.trim()) {
    conditions.push('country_code = ?');
    params.push(country_code);
  }

  if (category.trim()) {
    conditions.push('category = ?');
    params.push(category);
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const rows = db.prepare(`
    SELECT * FROM contacts
    ${whereSql}
    ORDER BY id DESC
  `).all(...params);

  res.json(rows);
});

// GET /contacts/stats → 統計資料
app.get('/contacts/stats', (req, res) => {
  const total = db.prepare(`
    SELECT COUNT(*) AS count 
    FROM contacts
  `).get().count;

  const byCountry = db.prepare(`
    SELECT country_code, COUNT(*) AS count
    FROM contacts
    GROUP BY country_code
    ORDER BY count DESC
  `).all();

  const byCategory = db.prepare(`
    SELECT category, COUNT(*) AS count
    FROM contacts
    GROUP BY category
    ORDER BY count DESC
  `).all();

  res.json({
    total,
    byCountry,
    byCategory
  });
});

// POST /contacts → 新增一筆資料
app.post('/contacts', (req, res) => {
  const {
    name,
    phone,
    country_code = '+886',
    category = '其他',
    note = '',
    forceDuplicateName = false
  } = req.body;

  const cleanName = String(name || '').trim();
  const cleanPhone = normalizePhone(phone);

  if (!cleanName || !cleanPhone) {
    return res.status(400).json({ error: '姓名與電話不可為空' });
  }

  if (!validatePhone(country_code, cleanPhone)) {
    return res.status(400).json({
      error: '電話號碼格式不正確。台灣手機請輸入 09 開頭共 10 碼。'
    });
  }

  // 檢查國碼 + 電話是否重複
  const duplicatePhone = db.prepare(`
    SELECT * FROM contacts
    WHERE country_code = ? AND phone = ?
  `).get(country_code, cleanPhone);

  if (duplicatePhone) {
    return res.status(409).json({
      error: '此國碼與電話號碼已存在，請勿重複新增'
    });
  }

  // 檢查姓名是否重複
  const duplicateName = db.prepare(`
    SELECT * FROM contacts
    WHERE name = ?
  `).get(cleanName);

  if (duplicateName && !forceDuplicateName) {
    return res.status(409).json({
      error: '此姓名已存在，是否仍要新增？',
      code: 'DUPLICATE_NAME'
    });
  }

  const result = db.prepare(`
    INSERT INTO contacts (name, country_code, phone, category, note)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    cleanName,
    country_code,
    cleanPhone,
    category,
    String(note || '').trim()
  );

  res.status(201).json({
    message: '新增成功',
    id: result.lastInsertRowid
  });
});

// PUT /contacts/:id → 修改指定 id 的資料
app.put('/contacts/:id', (req, res) => {
  const {
    name,
    phone,
    country_code = '+886',
    category = '其他',
    note = ''
  } = req.body;

  const id = req.params.id;

  if (!contactExists(id)) {
    return res.status(404).json({ error: '找不到此聯絡人' });
  }

  const cleanName = String(name || '').trim();
  const cleanPhone = normalizePhone(phone);

  if (!cleanName || !cleanPhone) {
    return res.status(400).json({ error: '姓名與電話不可為空' });
  }

  if (!validatePhone(country_code, cleanPhone)) {
    return res.status(400).json({
      error: '電話號碼格式不正確。台灣手機請輸入 09 開頭共 10 碼。'
    });
  }

  // 修改時，檢查電話是否被其他人使用
  const duplicatePhone = db.prepare(`
    SELECT * FROM contacts
    WHERE country_code = ? AND phone = ? AND id != ?
  `).get(country_code, cleanPhone, id);

  if (duplicatePhone) {
    return res.status(409).json({
      error: '此國碼與電話號碼已被其他聯絡人使用'
    });
  }

  db.prepare(`
    UPDATE contacts
    SET 
      name = ?,
      country_code = ?,
      phone = ?,
      category = ?,
      note = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    cleanName,
    country_code,
    cleanPhone,
    category,
    String(note || '').trim(),
    id
  );

  res.json({ message: '修改成功' });
});

// DELETE /contacts/:id → 刪除指定 id 的資料
app.delete('/contacts/:id', (req, res) => {
  const id = req.params.id;

  if (!contactExists(id)) {
    return res.status(404).json({ error: '找不到此聯絡人' });
  }

  db.prepare(`
    DELETE FROM contacts 
    WHERE id = ?
  `).run(id);

  res.json({ message: '刪除成功' });
});

// 測試伺服器狀態
app.get('/api/status', (req, res) => {
  res.json({
    message: '伺服器正常運作中',
    time: new Date().toISOString()
  });
});

// 啟動伺服器
const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`伺服器已啟動：http://localhost:${PORT}`);
});