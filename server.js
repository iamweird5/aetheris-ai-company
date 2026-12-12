require('dotenv').config();
const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = (process.env.OPENAI_API_KEY || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET || '').trim();
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();

const pool = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
if (pool) {
  pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      clinic TEXT,
      email TEXT,
      inquiry TEXT,
      reply TEXT,
      stage TEXT DEFAULT 'Replied',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS chat_history (
      id SERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      clinic TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS clinic_knowledge (
      id SERIAL PRIMARY KEY,
      clinic TEXT NOT NULL,
      fact TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `).catch(err => console.error('DB init error:', err.message));
}

const state = {
  autoScale: true,
  threshold: 3,
  pendingQueue: 0,
  mrr: 5196,
  lastAiError: null,
  lastAiProvider: null,
  memorySessions: {},
  memoryKnowledge: {},
  agents: [
    { id: 1, name: 'Aria-01', role: 'Support & Sales Concierge', status: 'Working', tasksDone: 42 },
    { id: 2, name: 'Vex-Outreach-02', role: 'Lead Prospector', status: 'Working', tasksDone: 68 },
    { id: 3, name: 'Kael-Closer-03', role: 'Sales Closer', status: 'Working', tasksDone: 19 }
  ],
  leads: []
};

function checkAutoScale() {
  const load = state.pendingQueue / Math.max(1, state.agents.length);
  if (state.autoScale && load > state.threshold && state.agents.length < 16) {
    const id = state.agents.length + 1;
    const roles = ['Sales Closer', 'Support Specialist', 'Lead Prospector'];
    const role = roles[id % roles.length];
    state.agents.push({ id, name: `${role.split(' ')[0]}-Auto-${String(id).padStart(2, '0')}`, role, status: 'Working', tasksDone: 1 });
    state.pendingQueue = Math.max(0, state.pendingQueue - 3);
  }
}

async function getSessionHistory(sessionId) {
  if (!sessionId) return [];
  if (pool) {
    try {
      const r = await pool.query('SELECT role, content FROM chat_history WHERE session_id = $1 ORDER BY id DESC LIMIT 12', [sessionId]);
      return r.rows.reverse();
    } catch (_) {}
  }
  return (state.memorySessions[sessionId] || []).slice(-12);
}

async function appendSessionMessage(sessionId, clinic, role, content) {
  if (!sessionId) return;
  if (!state.memorySessions[sessionId]) state.memorySessions[sessionId] = [];
  state.memorySessions[sessionId].push({ role, content });
  if (pool) {
    try {
      await pool.query('INSERT INTO chat_history (session_id, clinic, role, content) VALUES ($1, $2, $3, $4)', [sessionId, clinic, role, content]);
    } catch (_) {}
  }
}

async function getClinicKnowledge(clinic) {
  if (pool) {
    try {
      const r = await pool.query('SELECT fact FROM clinic_knowledge WHERE clinic = $1 ORDER BY id DESC LIMIT 20', [clinic]);
      return r.rows.map(x => x.fact);
    } catch (_) {}
  }
  return state.memoryKnowledge[clinic] || [];
}

async function addClinicKnowledge(clinic, fact) {
  if (!state.memoryKnowledge[clinic]) state.memoryKnowledge[clinic] = [];
  state.memoryKnowledge[clinic].unshift(fact);
  if (pool) {
    try {
      await pool.query('INSERT INTO clinic_knowledge (clinic, fact) VALUES ($1, $2)', [clinic, fact]);
    } catch (_) {}
  }
}

async function saveLead(lead) {
  state.leads.unshift(lead);
  if (!pool) return;
  try {
    await pool.query('INSERT INTO leads (clinic, email, inquiry, reply, stage) VALUES ($1, $2, $3, $4, $5)', [lead.clinic, lead.email, lead.inquiry, lead.reply, lead.stage]);
  } catch (err) {
    console.error('DB save error:', err.message);
  }
}

async function notifyOwner(subject, text) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({ from: process.env.SMTP_USER, to: process.env.NOTIFY_EMAIL || process.env.SMTP_USER, subject, text });
  } catch (_) {}
}

async function callGemini(model, sys, contents) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Empty Gemini response');
  return text;
}

async function askAI(prompt, clinicName, history = [], learnedFacts = []) {
  const clinic = clinicName || 'Aetheris';
  const knowledgeBlock = learnedFacts.length ? `\n\nLearned facts about ${clinic}:\n- ${learnedFacts.join('\n- ')}` : '';
  const sys = `You are an adaptive, emotionally intelligent 24/7 receptionist for ${clinic}. Do not use canned scripts. Read the full conversation, notice what details you still need (such as the visitor's name, best phone/email, urgency, insurance/service needs, or preferred time), and naturally ask the next most helpful follow-up question—only 1 or 2 questions at a time. Never invent live calendar availability you don't have; let them know the team will confirm the exact slot.${knowledgeBlock}`;

  const geminiContents = [
    ...history.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    { role: 'user', parts: [{ text: prompt }] }
  ];

  if (GEMINI_API_KEY) {
    for (const model of ['gemini-3.8-flash', 'gemini-2.5-flash']) {
      try {
        const txt = await callGemini(model, sys, geminiContents);
        state.lastAiError = null;
        state.lastAiProvider = model;
        return txt;
      } catch (err) {
        state.lastAiError = `${model}: ${err.message}`;
      }
    }
  }

  if (OPENAI_API_KEY) {
    try {
      const msgs = [{ role: 'system', content: sys }, ...history.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })), { role: 'user', content: prompt }];
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` },
        body: JSON.stringify({ model: 'gpt-4o-mini', messages: msgs })
      });
      const data = await res.json();
      if (res.ok && data?.choices?.[0]?.message?.content) {
        state.lastAiError = null;
        state.lastAiProvider = 'openai';
        return data.choices[0].message.content;
      }
      state.lastAiError = `openai: ${data?.error?.message || res.status}`;
    } catch (err) {
      state.lastAiError = `openai: ${err.message}`;
    }
  }

  state.lastAiProvider = 'fallback';
  return 'Thanks for reaching out! Share your name and phone number and our front desk will follow up first thing.';
}

app.get('/widget.js', (req, res) => {
  res.type('application/javascript');
  res.send(`(function(){
    var s=document.currentScript;
    var clinic=(s&&s.getAttribute('data-clinic'))||'Our Clinic';
    var color=(s&&s.getAttribute('data-color'))||'#1E5F4B';
    var base=(s&&s.src)?new URL(s.src).origin:'https://aetheris-ai-company.onrender.com';
    var sid='ae_'+Math.random().toString(36).slice(2);
    var btn=document.createElement('button');
    btn.textContent='Chat with '+clinic;
    btn.style.cssText='position:fixed;bottom:20px;right:20px;z-index:99999;background:'+color+';color:#fff;border:none;border-radius:999px;padding:12px 18px;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.2)';
    var box=document.createElement('div');
    box.style.cssText='display:none;position:fixed;bottom:76px;right:20px;width:340px;max-width:calc(100vw - 32px);height:420px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;z-index:99999;box-shadow:0 16px 40px rgba(0,0,0,.2);flex-direction:column;overflow:hidden;font-family:system-ui,sans-serif';
    box.innerHTML='<div style="background:'+color+';color:#fff;padding:12px 16px;font-weight:600;display:flex;justify-content:space-between;align-items:center"><span>'+clinic+' Reception</span><span id="ae-x" style="cursor:pointer">✕</span></div><div id="ae-log" style="flex:1;padding:12px;overflow-y:auto;font-size:13px;background:#faf9f6"><div style="background:#f2efe9;padding:8px 12px;border-radius:12px;margin-bottom:8px">Hi! How can we help you book an appointment or answer a question today?</div></div><form id="ae-f" style="display:flex;padding:8px;border-top:1px solid #e2e8f0;gap:6px"><input id="ae-i" placeholder="Type your question..." style="flex:1;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px"/><button type="submit" style="background:'+color+';color:#fff;border:none;border-radius:8px;padding:0 14px;font-weight:600;cursor:pointer">Send</button></form>';
    document.body.appendChild(btn);document.body.appendChild(box);
    btn.onclick=function(){box.style.display=box.style.display==='flex'?'none':'flex';};
    box.querySelector('#ae-x').onclick=function(){box.style.display='none';};
    box.querySelector('#ae-f').onsubmit=async function(e){
      e.preventDefault();var i=box.querySelector('#ae-i');var m=i.value.trim();if(!m)return;i.value='';
      var log=box.querySelector('#ae-log');
      log.innerHTML+='<div style="text-align:right;margin-bottom:8px"><span style="display:inline-block;background:'+color+';color:#fff;padding:8px 12px;border-radius:12px">'+m.replace(/</g,'&lt;')+'</span></div>';
      var r='Thanks! Please leave your name and phone number and our team will confirm.';
      try{var res=await fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:m,clinicName:clinic,sessionId:sid})});if(res.ok){var d=await res.json();if(d.reply)r=d.reply;}}catch(_){}
      log.innerHTML+='<div style="margin-bottom:8px"><span style="display:inline-block;background:#f2efe9;color:#16221f;padding:8px 12px;border-radius:12px">'+r+'</span></div>';
      log.scrollTop=log.scrollHeight;
    };
  })();`);
});

app.post('/api/learn', async (req, res) => {
  const { clinicName = 'Aetheris', fact } = req.body || {};
  if (!fact) return res.status(400).json({ error: 'fact is required' });
  await addClinicKnowledge(clinicName, fact);
  res.json({ learned: true, clinicName, fact });
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, customerEmail, clinicName, sessionId } = req.body;
    const clinic = clinicName || 'Aetheris';
    state.pendingQueue += 1;
    checkAutoScale();
    const [history, learnedFacts] = await Promise.all([
      getSessionHistory(sessionId),
      getClinicKnowledge(clinic)
    ]);
    const reply = await askAI(message, clinic, history, learnedFacts);
    await appendSessionMessage(sessionId, clinic, 'user', message);
    await appendSessionMessage(sessionId, clinic, 'assistant', reply);
    await saveLead({
      clinic,
      email: customerEmail || 'web-visitor',
      inquiry: message,
      reply,
      stage: String(message).startsWith('TRIAL') ? 'Trial Requested' : 'Replied',
      createdAt: new Date().toISOString()
    });
    state.pendingQueue = Math.max(0, state.pendingQueue - 1);
    state.agents[0].tasksDone += 1;
    if (String(message).startsWith('TRIAL')) {
      notifyOwner(`New Aetheris Trial Request: ${message}`, `Email: ${customerEmail || 'none'}\nDetails: ${message}`);
    }
    res.json({ reply, provider: state.lastAiProvider, agents: state.agents.length });
  } catch (err) {
    res.status(500).json({ error: 'Agent failed to respond', details: err.message });
  }
});

app.post('/api/checkout', async (req, res) => {
  if (!STRIPE_SECRET_KEY) return res.status(400).json({ error: 'STRIPE_SECRET_KEY is not configured.' });
  try {
    const { plan = 'Growth Practice', price = 599 } = req.body || {};
    const origin = `${req.protocol}://${req.get('host')}`;
    const params = new URLSearchParams({
      mode: 'subscription',
      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancelled`,
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][product_data][name]': `Aetheris - ${plan}`,
      'line_items[0][price_data][unit_amount]': String(Math.round(Number(price) * 100)),
      'line_items[0][price_data][recurring][interval]': 'month',
      'line_items[0][quantity]': '1'
    });
    const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });
    const session = await stripeRes.json();
    if (!stripeRes.ok) return res.status(400).json({ error: session?.error?.message || 'Stripe error' });
    res.json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/outreach', async (req, res) => {
  const { toEmail, companyName } = req.body;
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return res.status(400).json({ error: 'Configure SMTP_USER and SMTP_PASS in Render.' });
  try {
    const emailBody = await askAI(`Write a short, warm 3-sentence email to ${companyName} offering a free 14-day trial of our 24/7 after-hours clinic receptionist.`);
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({ from: process.env.SMTP_USER, to: toEmail, subject: `After-hours patient coverage for ${companyName}`, text: emailBody });
    res.json({ status: 'sent', toEmail, preview: emailBody });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/status', async (req, res) => {
  let dbLeads = state.leads.slice(0, 20);
  let leadsCount = state.leads.length;
  if (pool) {
    try {
      const r = await pool.query('SELECT id, clinic, email, inquiry, reply, stage, created_at FROM leads ORDER BY id DESC LIMIT 20');
      const c = await pool.query('SELECT COUNT(*)::int AS count FROM leads');
      dbLeads = r.rows;
      leadsCount = c.rows[0]?.count ?? dbLeads.length;
    } catch (_) {}
  }
  res.json({
    status: 'ok',
    aiConfigured: Boolean(OPENAI_API_KEY || GEMINI_API_KEY),
    geminiConfigured: Boolean(GEMINI_API_KEY),
    lastAiProvider: state.lastAiProvider,
    lastAiError: state.lastAiError,
    stripeConfigured: Boolean(STRIPE_SECRET_KEY),
    dbConfigured: Boolean(pool),
    widgetReady: true,
    agents: state.agents,
    leadsCount,
    leads: dbLeads,
    mrr: state.mrr
  });
});

app.listen(PORT, () => console.log(`Aetheris running on port ${PORT}`));
