require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./database');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_fintrack_jwt_key_123';
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Middleware
app.use(cors());
app.use((req, res, next) => {
  console.log(`📡 [${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
  next();
});
app.use(express.json({ limit: '15mb' })); // large limit for base64 images

// --- Authentication Middleware ---
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Access denied. No token provided.' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token.' });
    req.user = user;
    next();
  });
}

// --- Helper: build a clean spending summary for prompts ---
function buildSpendingSummary(transactions) {
  if (!transactions || transactions.length === 0) return 'No transactions recorded yet.';
  const categoryTotals = {};
  let totalIncome = 0;
  let totalExpenses = 0;
  transactions.forEach(tx => {
    if (tx.amount > 0) {
      totalIncome += tx.amount;
    } else {
      totalExpenses += Math.abs(tx.amount);
      const cat = tx.category || 'Other';
      categoryTotals[cat] = (categoryTotals[cat] || 0) + Math.abs(tx.amount);
    }
  });
  const breakdown = Object.entries(categoryTotals)
    .sort((a, b) => b[1] - a[1])
    .map(([cat, amt]) => `${cat}: ₹${amt.toFixed(0)}`)
    .join(', ');
  return `Income: ₹${totalIncome.toFixed(0)}, Expenses: ₹${totalExpenses.toFixed(0)}, Breakdown: ${breakdown || 'none'}, Total transactions: ${transactions.length}`;
}

// =============================================
// HEALTH CHECK
// =============================================
app.get('/', (req, res) => {
  res.json({ status: 'OK', message: 'FinTrack AI Backend is running. Use the frontend at http://localhost:5173' });
});

app.get('/api/status', (req, res) => {
  res.json({ status: 'OK', message: 'API is reachable through proxy' });
});

// =============================================
// AUTH ENDPOINTS (unchanged)
// =============================================

app.post('/api/register', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required.' });
  try {
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    db.run('INSERT INTO users (email, password_hash) VALUES (?, ?)', [email, passwordHash], function (err) {
      if (err) {
        if (err.message.includes('UNIQUE constraint failed')) return res.status(400).json({ error: 'Email already exists.' });
        return res.status(500).json({ error: 'Database error.' });
      }
      const token = jwt.sign({ id: this.lastID, email }, JWT_SECRET, { expiresIn: '7d' });
      res.status(201).json({ message: 'User created successfully', token });
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required.' });
  db.get('SELECT * FROM users WHERE email = ?', [email], async (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error.' });
    if (!user) return res.status(400).json({ error: 'Invalid email or password.' });
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) return res.status(400).json({ error: 'Invalid email or password.' });
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ message: 'Logged in successfully', token });
  });
});

// =============================================
// TRANSACTION ENDPOINTS (unchanged)
// =============================================

app.get('/api/transactions', authenticateToken, (req, res) => {
  const userId = req.user.id;
  db.all('SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC', [userId], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/transactions', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { name, amount, category, type, date, color } = req.body;
  if (!name || amount === undefined || !category || !type || !date || !color) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  db.run(
    'INSERT INTO transactions (user_id, name, amount, category, type, date, color) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId, name, amount, category, type, date, color],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.status(201).json({ id: this.lastID, user_id: userId, name, amount, category, type, date, color });
    }
  );
});

app.get('/api/stats', authenticateToken, (req, res) => {
  const userId = req.user.id;
  db.get('SELECT SUM(amount) as total FROM transactions WHERE user_id = ?', [userId], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    db.get('SELECT SUM(amount) as income FROM transactions WHERE user_id = ? AND amount > 0', [userId], (err, incomeRow) => {
      db.get('SELECT SUM(amount) as expenses FROM transactions WHERE user_id = ? AND amount < 0', [userId], (err, expenseRow) => {
        res.json({
          totalBalance: row.total || 0,
          monthlyIncome: incomeRow.income || 0,
          monthlyExpenses: Math.abs(expenseRow.expenses) || 0
        });
      });
    });
  });
});

// =============================================
// AI FEATURE 1: BUDGET COACH
// =============================================
app.post('/api/ai-coach', authenticateToken, async (req, res) => {
  const { message } = req.body;
  const userId = req.user.id;
  try {
    const rows = await new Promise((resolve, reject) =>
      db.all('SELECT * FROM transactions WHERE user_id = ?', [userId], (err, rows) => err ? reject(err) : resolve(rows))
    );
    const summary = buildSpendingSummary(rows);
    const model = genAI.getGenerativeModel({ model: 'gemini-3.6-flash' });
    const prompt = `You are a friendly, expert AI financial coach for an Indian user. Be direct, specific and encouraging.

Their financial data: ${summary}

User question: "${message || 'Give me personalized, specific saving tips based on my spending data.'}"

Rules:
- Use ₹ for currency
- Give concrete numbers (e.g., "Cut coffee by ₹500/month")
- Be conversational, not robotic
- If no transactions, give general Indian finance tips
- Keep response under 200 words`;

    const result = await model.generateContent(prompt);
    const responseText = result.response.text();
    console.log('🤖 AI Coach Response:', responseText);
    res.json({ reply: responseText });
  } catch (err) {
    console.error('AI Coach error:', err);
    res.status(500).json({ error: 'AI service temporarily unavailable: ' + err.message });
  }
});

// =============================================
// AI FEATURE 2: SMART CATEGORIZATION
// =============================================
const ALL_CATEGORIES = ['Food & Dining', 'Groceries', 'Transport', 'Shopping', 'Entertainment', 'Utilities', 'Healthcare', 'Education', 'Salary', 'Freelance', 'Investment', 'Travel', 'Other'];

app.post('/api/ai-categorize', authenticateToken, async (req, res) => {
  const { description, amount } = req.body;
  if (!description) return res.status(400).json({ error: 'Description required', category: 'Other' });
  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-3.6-flash' });
    const prompt = `Classify this transaction into exactly one category from this list: ${ALL_CATEGORIES.join(', ')}

Transaction: "${description}", Amount: ₹${Math.abs(amount || 0)}

Reply with ONLY the category name. Nothing else.`;
    const result = await model.generateContent(prompt);
    const raw = result.response.text().trim().replace(/["'.]/g, '');
    const category = ALL_CATEGORIES.find(c => c.toLowerCase() === raw.toLowerCase()) || 'Other';
    res.json({ category });
  } catch (err) {
    res.json({ category: 'Other' });
  }
});

// =============================================
// AI FEATURE 3: PREDICTIVE INSIGHTS
// =============================================
app.post('/api/ai-predict', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const rows = await new Promise((resolve, reject) =>
      db.all('SELECT * FROM transactions WHERE user_id = ?', [userId], (err, rows) => err ? reject(err) : resolve(rows))
    );
    const summary = buildSpendingSummary(rows);
    const model = genAI.getGenerativeModel({ model: 'gemini-3.6-flash' });
    const prompt = `Based on this Indian user's finances: ${summary}

Return ONLY this JSON (no markdown, no extra text):
{
  "predictions": [
    {"category": "string", "current": number, "predicted": number, "trend": "up|down|stable", "tip": "short actionable tip in ₹"}
  ],
  "savingsPotential": number,
  "summary": "one sentence prediction",
  "riskLevel": "low|medium|high"
}

Use real category names and realistic Indian rupee amounts.`;
    const result = await model.generateContent(prompt);
    const text = result.response.text().replace(/```json?|```/g, '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Invalid AI response format');
    res.json(JSON.parse(jsonMatch[0]));
  } catch (err) {
    console.error('Prediction error:', err);
    res.status(500).json({ error: 'Prediction failed: ' + err.message });
  }
});

// =============================================
// AI FEATURE 4: RECEIPT SCANNER (Gemini Vision)
// =============================================
app.post('/api/ai-receipt', authenticateToken, async (req, res) => {
  const { imageBase64, mimeType } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'No image provided' });
  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-3.6-flash' });
    const prompt = `Analyze this receipt image carefully. Extract all purchase details.

Return ONLY this JSON (no markdown):
{
  "store": "store name or Unknown",
  "date": "date from receipt or today's date",
  "items": [
    {"name": "item name", "amount": number, "category": "Food & Dining|Groceries|Shopping|Other"}
  ],
  "total": total_number,
  "tax": tax_number_or_0,
  "currency": "INR"
}

If amounts appear to be in USD/other currency, convert to INR (multiply USD by 83).
Return valid JSON only.`;

    const imagePart = { inlineData: { data: imageBase64, mimeType: mimeType || 'image/jpeg' } };
    const result = await model.generateContent([prompt, imagePart]);
    const text = result.response.text().replace(/```json?|```/g, '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Could not parse receipt data');
    res.json(JSON.parse(jsonMatch[0]));
  } catch (err) {
    console.error('Receipt error:', err);
    res.status(500).json({ error: 'Receipt parsing failed: ' + err.message });
  }
});

// =============================================
// AI FEATURE 5: COMMUNITY SPENDING TRENDS
// =============================================
app.get('/api/community-trends', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const rows = await new Promise((resolve, reject) =>
      db.all('SELECT * FROM transactions WHERE user_id = ?', [userId], (err, rows) => err ? reject(err) : resolve(rows))
    );
    const categoryTotals = {};
    rows.forEach(tx => {
      if (tx.amount < 0) {
        const cat = tx.category || 'Other';
        categoryTotals[cat] = (categoryTotals[cat] || 0) + Math.abs(tx.amount);
      }
    });
    // Realistic Indian metro monthly averages in ₹
    const communityAverages = {
      'Food & Dining': 4800, 'Groceries': 6000, 'Transport': 3200,
      'Shopping': 5500, 'Entertainment': 2200, 'Utilities': 2800,
      'Healthcare': 1800, 'Education': 4000, 'Travel': 3000, 'Other': 1500
    };
    const comparison = Object.entries(communityAverages).map(([category, communityAvg]) => {
      const userSpend = Math.round(categoryTotals[category] || 0);
      const diff = communityAvg > 0 ? Math.round(((userSpend - communityAvg) / communityAvg) * 100) : 0;
      return { category, userSpend, communityAvg, difference: diff };
    }).filter(item => item.userSpend > 0 || item.communityAvg > 0);
    res.json({ comparison, totalUsers: 14293, city: 'Metro Cities' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================
// AI FEATURE 6: SMART INSIGHTS (for InsightsPage)
// =============================================
app.get('/api/ai-insights', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const rows = await new Promise((resolve, reject) =>
      db.all('SELECT * FROM transactions WHERE user_id = ?', [userId], (err, rows) => err ? reject(err) : resolve(rows))
    );
    const summary = buildSpendingSummary(rows);
    const model = genAI.getGenerativeModel({ model: 'gemini-3.6-flash' });
    const prompt = `Analyze this Indian user's finances: ${summary}

Return ONLY this JSON array (no markdown, no extra text):
[
  {"type": "warning|tip|positive|action", "title": "short title", "desc": "2-3 sentence insight with specific ₹ amounts"},
  {"type": "warning|tip|positive|action", "title": "short title", "desc": "2-3 sentence insight with specific ₹ amounts"},
  {"type": "warning|tip|positive|action", "title": "short title", "desc": "2-3 sentence insight with specific ₹ amounts"},
  {"type": "warning|tip|positive|action", "title": "short title", "desc": "2-3 sentence insight with specific ₹ amounts"}
]

Make insights specific to their data. If no data, give general Indian finance tips.`;
    const result = await model.generateContent(prompt);
    const text = result.response.text().replace(/```json?|```/g, '').trim();
    console.log('🤖 AI Insights Raw:', text);
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      console.error('❌ AI Insights Parsing Failed. Raw text was:', text);
      throw new Error('Invalid AI response format');
    }
    const insights = JSON.parse(jsonMatch[0]);
    res.json(insights);
  } catch (err) {
    console.error('Insights error:', err);
    res.status(500).json({ error: 'Insights generation failed', message: err.message });
  }
});

// --- Error Handler ---
app.use((err, req, res, next) => {
  console.error('🔥 Server Error:', err);
  res.status(500).json({ error: 'Internal Server Error', message: err.message });
});

// Start Server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 FinTrack AI Backend running on http://localhost:${PORT}`);
  console.log(`🤖 Gemini AI: ${process.env.GEMINI_API_KEY ? 'CONNECTED' : 'NO API KEY FOUND'}`);
});
