require('dotenv').config();
const express = require('express');
const path = require('path');
const cors = require('cors');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

const PLAN_PRICES_CENTS = {
  'Single Clinic': 29900,
  'Growth Practice': 59900
};

const pool = DATABASE_URL
  ? new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;

const state = {
  autoScale: true,
  threshold: 3,
  pendingQueue: 0,
  lastAiProvider: null,
  lastAiError: null,
  rateLimits: new Map(),
  agents: [
    { id: 1, name: 'Aria-01', role: 'Support & Sales Concierge', status: 'Working', tasksDone: 0 },
    { id: 2, name: 'Vex-Outreach-02', role: 'Lead Prospector', status: 'Working', tasksDone: 0 },
    { id: 3, name: 'Kael-Closer-03', role: 'Sales Closer', status: 'Working', tasksDone: 0 }
  ],
  leads: [],
  memoryChats: {},
  memoryKnowledge: {}
};

function rateLimit(bucket, maxPerMinute) {
  return (req, res, next) => {
    const ip = req.ip || 'unknown';
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const entry = state.rateLimits.get(key) || { count: 0, resetAt: now + 60000 };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + 60000;
    }
    entry.count += 1;
    state.rateLimits.set(key, entry);
    if (entry.count > maxPerMinute) {
      return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };
}

async function cleanupOldData() {
  if (!pool) return;
  try {
    await pool.query("DELETE FROM leads WHERE created_at < NOW() - INTERVAL '30 days'");
    await pool.query("DELETE FROM chat_history WHERE created_at < NOW() - INTERVAL '30 days'");
  } catch (err) {
    console.error('Retention cleanup error:', err.message);
  }
}

async function initDb() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        session_id TEXT,
        clinic TEXT DEFAULT 'Aetheris',
        email TEXT DEFAULT 'web-visitor',
        visitor_name TEXT,
        visitor_phone TEXT,
        inquiry TEXT NOT NULL,
        reply TEXT NOT NULL,
        stage TEXT DEFAULT 'Replied',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS session_id TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS visitor_name TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS visitor_phone TEXT;
      CREATE TABLE IF NOT EXISTS chat_history (
        id SERIAL PRIMARY KEY,
        session_id TEXT NOT NULL,
        clinic TEXT NOT NULL,
        role TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS clinic_knowledge (
        id SERIAL PRIMARY KEY,
        clinic TEXT NOT NULL,
        fact TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    const existingKnowledge = await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM clinic_knowledge WHERE LOWER(clinic) = 'aetheris'"
    );
    if ((existingKnowledge.rows[0]?.cnt || 0) === 0) {
      await pool.query(
        'INSERT INTO clinic_knowledge (clinic, fact) VALUES ($1, $2)',
        [
          'Aetheris',
          'Open Mon-Fri 8:30 AM-6:00 PM and Sat 9:00 AM-3:00 PM (closed Sun). We hold daily emergency spots at 9:30 AM and 11:15 AM, and accept all major Canadian dental insurance with direct billing. Front desk confirms final bookings.'
        ]
      );
    }
    await cleanupOldData();
    setInterval(cleanupOldData, 24 * 60 * 60 * 1000);
  } catch (err) {
    console.error('DB init error:', err.message);
  }
}
initDb();

const adminLimiter = rateLimit('admin', 10);
function requireAdmin(req, res, next) {
  adminLimiter(req, res, () => {
  const token = req.headers['x-admin-key'] || '';
  if (!ADMIN_PASSWORD || token !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized. Set ADMIN_PASSWORD in Render and provide x-admin-key.' });
  }
  next();
  });
}

function checkAutoScale() {
  const load = state.pendingQueue / Math.max(1, state.agents.length);
  if (state.autoScale && load > state.threshold && state.agents.length < 12) {
    const id = state.agents.length + 1;
    const roles = ['Sales Closer', 'Support Specialist', 'Lead Prospector'];
    const role = roles[id % roles.length];
    state.agents.push({
      id,
      name: `${role.split(' ')[0]}-Auto-${String(id).padStart(2, '0')}`,
      role,
      status: 'Working',
      tasksDone: 0
    });
    state.pendingQueue = Math.max(0, state.pendingQueue - 3);
  }
}

const NON_NAME_WORDS = new Set([
  'in', 'pain', 'hurting', 'sick', 'calling', 'asking', 'looking', 'trying',
  'sorry', 'having', 'experiencing', 'available', 'free', 'new', 'here', 'fine', 'good'
]);

function extractContactDetails(text, providedEmail, providedName, providedPhone) {
  const phoneMatch = text.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/);
  const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const nameMatch = text.match(/(?:my name is|this is|call me)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i)
    || text.match(/(?:i'm|i am)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);

  let parsedName = null;
  if (nameMatch) {
    const candidate = nameMatch[1].trim();
    const firstWord = candidate.split(/\s+/)[0].toLowerCase();
    if (!NON_NAME_WORDS.has(firstWord)) parsedName = candidate;
  }

  return {
    name: providedName || parsedName,
    phone: providedPhone || (phoneMatch ? phoneMatch[0].trim() : null),
    email: providedEmail || (emailMatch ? emailMatch[0].trim() : null)
  };
}

function safeFallbackReply(message) {
  const q = message.toLowerCase();
  const urgentKeywords = ['pain', 'hurt', 'bleed', 'swell', 'breath', 'swallow', 'emergency', 'fever', 'ache'];
  if (urgentKeywords.some(k => q.includes(k))) {
    return 'If you are experiencing severe swelling, fever, or trouble breathing or swallowing, please call 911 or go to the nearest emergency room immediately. Otherwise, please share your name and phone number and our front desk will follow up.';
  }
  return 'Thanks for reaching out! Share your name and phone number and our front desk will follow up.';
}

async function getClinicFacts(clinic) {
  if (pool) {
    try {
      const res = await pool.query(
        'SELECT fact FROM clinic_knowledge WHERE LOWER(clinic) = LOWER($1) ORDER BY id ASC',
        [clinic]
      );
      return res.rows.map(r => r.fact);
    } catch (_) {}
  }
  return state.memoryKnowledge[clinic.toLowerCase()] || [];
}

async function getChatHistory(sessionId, clinic) {
  if (!sessionId) return [];
  if (pool) {
    try {
      const res = await pool.query(
        'SELECT role, message FROM chat_history WHERE session_id = $1 AND LOWER(clinic) = LOWER($2) ORDER BY id DESC LIMIT 12',
        [sessionId, clinic]
      );
      return res.rows.reverse();
    } catch (_) {}
  }
  return (state.memoryChats[`${clinic}:${sessionId}`] || []).slice(-12);
}

async function saveChatTurn(sessionId, clinic, role, message) {
  if (!sessionId) return;
  if (pool) {
    try {
      await pool.query(
        'INSERT INTO chat_history (session_id, clinic, role, message) VALUES ($1, $2, $3, $4)',
        [sessionId, clinic, role, message]
      );
      return;
    } catch (_) {}
  }
  const key = `${clinic}:${sessionId}`;
  state.memoryChats[key] = state.memoryChats[key] || [];
  state.memoryChats[key].push({ role, message });
}

function buildGeminiContents(history, currentMessage) {
  const raw = [
    ...history.map(h => ({
      role: h.role === 'model' || h.role === 'assistant' ? 'model' : 'user',
      text: h.message
    })),
    { role: 'user', text: currentMessage }
  ];

  const normalized = [];
  for (const item of raw) {
    if (normalized.length === 0 && item.role !== 'user') continue;
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === item.role) {
      prev.parts[0].text += '\n' + item.text;
    } else {
      normalized.push({ role: item.role, parts: [{ text: item.text }] });
    }
  }
  return normalized;
}

async function askGemini(systemPrompt, history, userMessage) {
  if (!GEMINI_API_KEY) {
    state.lastAiProvider = 'fallback';
    state.lastAiError = 'GEMINI_API_KEY is not set';
    return safeFallbackReply(userMessage);
  }

  const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
  const contents = buildGeminiContents(history, userMessage);
  let lastErr = '';

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents
        })
      });
      const data = await res.json();
      if (!res.ok) {
        lastErr = `${model}: ${data?.error?.message || res.statusText}`;
        continue;
      }
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) {
        state.lastAiProvider = model;
        state.lastAiError = lastErr || null;
        return text;
      }
      lastErr = `${model}: Empty response`;
    } catch (err) {
      lastErr = `${model}: ${err.message}`;
    }
  }

  state.lastAiProvider = 'fallback';
  state.lastAiError = lastErr || 'All Gemini models failed';
  return safeFallbackReply(userMessage);
}

async function sendOwnerAlert(subject, text) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
      from: process.env.SMTP_USER,
      to: process.env.NOTIFY_EMAIL || process.env.SMTP_USER,
      subject,
      text
    });
  } catch (err) {
    console.error('Alert email error:', err.message);
  }
}

// 1. Adaptive Multi-Turn Customer Chat & Single-Lead-Per-Session Capture
app.post('/api/chat', rateLimit('chat', 20), async (req, res) => {
  try {
    const { message, customerEmail, customerName, customerPhone, clinicName, sessionId } = req.body;
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'Message is required' });
    }
    const clinic = (clinicName || 'Aetheris').trim();
    const cleanMsg = String(message).trim();
    if (cleanMsg.length > 1000) {
      return res.status(400).json({ error: 'Message too long (max 1,000 characters).' });
    }
    const contact = extractContactDetails(cleanMsg, customerEmail, customerName, customerPhone);

    state.pendingQueue += 1;
    checkAutoScale();

    const [facts, history] = await Promise.all([
      getClinicFacts(clinic),
      getChatHistory(sessionId, clinic)
    ]);

    const learnedBlock = facts.length
      ? `\nKnown clinic facts & rules you have learned for ${clinic}:\n- ${facts.join('\n- ')}`
      : '';

    const systemPrompt = `You are a warm, attentive, human-sounding front-desk receptionist for ${clinic}.
Do NOT use robotic scripts or repeat questions the visitor already answered in the conversation history.
NEVER invent doctor names, specific open time slots, clinic hours, or automated SMS/text confirmations unless explicitly listed in the known clinic facts below—say our front desk will follow up to confirm.
If a visitor describes severe pain, swelling, fever, or trouble breathing or swallowing, immediately tell them to call 911 or go to the nearest emergency room right away.
Read the conversation carefully, respond directly and empathetically to what they just said, and naturally ask the next most helpful follow-up question (such as preferred time, service needed, name, or phone/email).
Keep replies concise (2 to 4 sentences).${learnedBlock}`;

    const reply = await askGemini(systemPrompt, history, cleanMsg);

    state.pendingQueue = Math.max(0, state.pendingQueue - 1);
    state.agents[0].tasksDone += 1;

    res.json({
      reply,
      agents: state.agents.length,
      provider: state.lastAiProvider
    });

    // Save history, leads, and alerts in the background after replying
    (async () => {
      try {
        await saveChatTurn(sessionId, clinic, 'user', cleanMsg);
        await saveChatTurn(sessionId, clinic, 'model', reply);

        if (pool) {
          let existing = null;
          if (sessionId) {
            const found = await pool.query('SELECT id FROM leads WHERE session_id = $1 LIMIT 1', [sessionId]);
            existing = found.rows[0] || null;
          }
          if (existing) {
            await pool.query(
              `UPDATE leads SET
                email = COALESCE($1, email),
                visitor_name = COALESCE($2, visitor_name),
                visitor_phone = COALESCE($3, visitor_phone),
                inquiry = inquiry || E'\n' || $4,
                reply = $5
              WHERE id = $6`,
              [contact.email, contact.name, contact.phone, cleanMsg, reply, existing.id]
            );
          } else {
            await pool.query(
              'INSERT INTO leads (session_id, clinic, email, visitor_name, visitor_phone, inquiry, reply, stage) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
              [sessionId || null, clinic, contact.email || 'web-visitor', contact.name, contact.phone, cleanMsg, reply, 'Replied']
            );
          }
        } else {
          const existing = sessionId ? state.leads.find(l => l.session_id === sessionId) : null;
          if (existing) {
            if (contact.email) existing.email = contact.email;
            if (contact.name) existing.visitor_name = contact.name;
            if (contact.phone) existing.visitor_phone = contact.phone;
            existing.inquiry += '\n' + cleanMsg;
            existing.reply = reply;
          } else {
            state.leads.unshift({
              id: state.leads.length + 1,
              session_id: sessionId || null,
              clinic,
              email: contact.email || 'web-visitor',
              visitor_name: contact.name,
              visitor_phone: contact.phone,
              inquiry: cleanMsg,
              reply,
              stage: 'Replied',
              created_at: new Date().toISOString()
            });
          }
        }

        if (cleanMsg.toUpperCase().startsWith('TRIAL REQUEST:') || contact.phone || contact.email) {
          sendOwnerAlert(
            `New Aetheris Lead: ${clinic}`,
            `Name: ${contact.name || 'Not provided'}\nPhone: ${contact.phone || 'Not provided'}\nEmail: ${contact.email || 'Not provided'}\nMessage: ${cleanMsg}`
          );
        }
      } catch (bgErr) {
        console.error('Background save error:', bgErr.message);
      }
    })();
  } catch (err) {
    res.status(500).json({ error: 'Agent failed to respond', details: err.message });
  }
});

// 2. Dynamic Clinic Learning Endpoints (Admin-Protected)
app.post('/api/learn', requireAdmin, async (req, res) => {
  const { clinicName, fact } = req.body;
  if (!fact || !String(fact).trim()) {
    return res.status(400).json({ error: 'fact is required' });
  }
  const clinic = (clinicName || 'Aetheris').trim();
  const cleanFact = String(fact).trim();

  if (pool) {
    try {
      await pool.query('INSERT INTO clinic_knowledge (clinic, fact) VALUES ($1, $2)', [clinic, cleanFact]);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  } else {
    const key = clinic.toLowerCase();
    state.memoryKnowledge[key] = state.memoryKnowledge[key] || [];
    state.memoryKnowledge[key].push(cleanFact);
  }
  res.json({ status: 'learned', clinic, fact: cleanFact });
});

app.get('/api/learn', requireAdmin, async (req, res) => {
  const clinic = (req.query.clinic || 'Aetheris').trim();
  const facts = await getClinicFacts(clinic);
  res.json({ clinic, facts });
});

// 3. Drop-In Embeddable Receptionist Widget
app.get('/widget.js', (req, res) => {
  res.type('application/javascript');
  res.send(`(function(){
  var s=document.currentScript;
  var clinic=(s&&s.getAttribute('data-clinic'))||'Our Clinic';
  var color=(s&&s.getAttribute('data-color'))||'#1E5F4B';
  var base=(s&&s.src)?new URL(s.src).origin:'';
  var sid='w-'+Math.random().toString(36).slice(2,11);
  var btn=document.createElement('button');
  btn.textContent='Chat with '+clinic;
  btn.style.cssText='position:fixed;bottom:20px;right:20px;z-index:99999;background:'+color+';color:#fff;border:none;border-radius:999px;padding:12px 18px;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.18)';
  var box=document.createElement('div');
  box.style.cssText='display:none;position:fixed;bottom:74px;right:20px;z-index:99999;width:330px;max-width:90vw;background:#fff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;box-shadow:0 16px 40px rgba(0,0,0,.2);font:14px system-ui,sans-serif';
  box.innerHTML='<div style="background:'+color+';color:#fff;padding:12px 16px;font-weight:600">'+clinic+' Reception</div><div id="aeth-msgs" style="height:260px;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#faf9f6"></div><form id="aeth-form" style="display:flex;border-top:1px solid #e2e8f0"><input id="aeth-in" placeholder="Ask a question..." style="flex:1;border:none;padding:10px 12px;outline:none;font-size:14px"/><button style="background:'+color+';color:#fff;border:none;padding:0 16px;font-weight:600;cursor:pointer">Send</button></form>';
  document.body.appendChild(btn);document.body.appendChild(box);
  btn.onclick=function(){box.style.display=box.style.display==='none'?'block':'none';};
  var msgs=box.querySelector('#aeth-msgs');
  function add(t,me){var d=document.createElement('div');d.textContent=t;d.style.cssText='padding:8px 12px;border-radius:12px;max-width:85%;align-self:'+(me?'flex-end;background:'+color+';color:#fff':'flex-start;background:#fff;border:1px solid #e6e3dc;color:#16221f');msgs.appendChild(d);msgs.scrollTop=msgs.scrollHeight;}
  add('Hi! Welcome to '+clinic+'. How can I help you today?',false);
  box.querySelector('#aeth-form').onsubmit=async function(e){
    e.preventDefault();var inp=box.querySelector('#aeth-in');var txt=inp.value.trim();if(!txt)return;
    add(txt,true);inp.value='';
    try{var r=await fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:txt,clinicName:clinic,sessionId:sid})});var d=await r.json();add(d.reply||'Thanks for reaching out!',false);}catch(_){add('Please leave your name and number and we will call you back shortly.',false);}
  };
})();`);
});

// 4. Stripe Subscription Checkout (Server-Enforced Pricing)
app.post('/api/checkout', rateLimit('checkout', 10), async (req, res) => {
  if (!STRIPE_SECRET_KEY) {
    return res.status(400).json({ error: 'Stripe is not configured yet.' });
  }
  const planName = PLAN_PRICES_CENTS[req.body?.plan] ? req.body.plan : 'Single Clinic';
  const unitAmount = PLAN_PRICES_CENTS[planName];
  try {
    const origin = `${req.protocol}://${req.get('host')}`;
    const params = new URLSearchParams({
      mode: 'subscription',
      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancelled`,
      'line_items[0][price_data][currency]': 'cad',
      'line_items[0][price_data][product_data][name]': `Aetheris — ${planName}`,
      'line_items[0][price_data][unit_amount]': String(unitAmount),
      'line_items[0][price_data][recurring][interval]': 'month',
      'line_items[0][quantity]': '1'
    });
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    });
    const data = await r.json();
    if (!r.ok) return res.status(400).json({ error: data?.error?.message || 'Stripe checkout failed' });
    res.json({ url: data.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Automated Email Outreach (Admin-Protected + CASL Footer)
app.post('/api/outreach', requireAdmin, async (req, res) => {
  const { toEmail, companyName, hasConsent } = req.body;
  if (!hasConsent) {
    return res.status(400).json({ error: 'CASL check: confirm express or implied consent (hasConsent: true) before sending.' });
  }
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return res.status(400).json({ error: 'Configure SMTP_USER and SMTP_PASS in Render to send real emails.' });
  }
  try {
    const emailBody = await askGemini(
      'Write concise, warm, non-spammy 3-sentence outreach emails for a clinic after-hours AI receptionist service called Aetheris.',
      [],
      `Write a short 3-sentence outreach email to ${companyName} offering a free 14-day trial of Aetheris so they stop losing evening and weekend patients to voicemail.`
    );
    const mailingAddress = process.env.OUTREACH_ADDRESS || 'Richmond Hill, ON, Canada (set OUTREACH_ADDRESS in Render)';
    const caslFooter = `\n\n---\nSent by Aetheris • ${mailingAddress} • ${process.env.SMTP_USER}\nReply "STOP" or email ${process.env.SMTP_USER} to unsubscribe.`;
    const fullBody = emailBody + caslFooter;

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
      from: process.env.SMTP_USER,
      to: toEmail,
      subject: `Quick after-hours patient idea for ${companyName}`,
      text: fullBody
    });
    res.json({ status: 'sent', toEmail, preview: fullBody });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Public Health Check (Zero PII / Zero Fake Metrics)
app.get('/api/status', (req, res) => {
  res.json({
    status: 'ok',
    aiConfigured: Boolean(GEMINI_API_KEY),
    geminiConfigured: Boolean(GEMINI_API_KEY),
    lastAiProvider: state.lastAiProvider,
    lastAiError: state.lastAiError,
    stripeConfigured: Boolean(STRIPE_SECRET_KEY),
    dbConfigured: Boolean(pool),
    widgetReady: true
  });
});

// 7. Admin Status & Leads (Protected by ADMIN_PASSWORD)
app.get('/api/admin/status', requireAdmin, async (req, res) => {
  let leads = state.leads;
  let leadsCount = state.leads.length;
  if (pool) {
    try {
      const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM leads');
      leadsCount = countRes.rows[0]?.cnt || 0;
      const rowsRes = await pool.query(
        'SELECT id, session_id, clinic, email, visitor_name, visitor_phone, inquiry, reply, stage, created_at FROM leads ORDER BY id DESC LIMIT 20'
      );
      leads = rowsRes.rows;
    } catch (_) {}
  }
  res.json({
    status: 'ok',
    aiConfigured: Boolean(GEMINI_API_KEY),
    lastAiProvider: state.lastAiProvider,
    lastAiError: state.lastAiError,
    stripeConfigured: Boolean(STRIPE_SECRET_KEY),
    dbConfigured: Boolean(pool),
    agents: state.agents,
    leadsCount,
    leads
  });
});

app.listen(PORT, () => {
  console.log(`Aetheris AI server running on port ${PORT}`);
});
