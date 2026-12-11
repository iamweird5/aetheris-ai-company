require('dotenv').config();
const express = require('express');
const path = require('path');
const cors = require('cors');
const nodemailer = require('nodemailer');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET || '';

const state = {
  autoScale: true,
  threshold: 3,
  pendingQueue: 0,
  mrr: 5196,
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
    state.agents.push({
      id,
      name: `${role.split(' ')[0]}-Auto-${String(id).padStart(2, '0')}`,
      role,
      status: 'Working',
      tasksDone: 1
    });
    state.pendingQueue = Math.max(0, state.pendingQueue - 3);
  }
}

async function askAI(prompt) {
  if (OPENAI_API_KEY) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }]
      })
    });
    const data = await res.json();
    return data?.choices?.[0]?.message?.content || 'Thanks for reaching out! How can we help your business today?';
  }
  if (GEMINI_API_KEY) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    });
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text || 'Thanks for reaching out! How can we help your business today?';
  }
  return 'Demo mode: Set OPENAI_API_KEY or GEMINI_API_KEY in Render environment variables to enable live AI responses.';
}

app.post('/api/chat', async (req, res) => {
  try {
    const { message, customerEmail } = req.body;
    state.pendingQueue += 1;
    checkAutoScale();
    const prompt = `You are Aria-01, a helpful AI sales and support agent for Aetheris AI (plans: $499/mo, $1,499/mo, $3,999/mo). Reply naturally and concisely to:\n\n"${message}"`;
    const reply = await askAI(prompt);
    state.leads.unshift({ id: state.leads.length + 1, email: customerEmail || 'web-visitor', inquiry: message, reply, stage: 'Replied', createdAt: new Date().toISOString() });
    state.pendingQueue = Math.max(0, state.pendingQueue - 1);
    state.agents[0].tasksDone += 1;
    res.json({ reply, agents: state.agents.length, paymentLink: process.env.PAYMENT_LINK_URL || null });
  } catch (err) {
    res.status(500).json({ error: 'Agent failed to respond', details: err.message });
  }
});

app.post('/api/checkout', async (req, res) => {
  if (!STRIPE_SECRET_KEY) {
    return res.status(400).json({ error: 'STRIPE_SECRET_KEY is not configured.' });
  }
  try {
    const { plan = 'Growth Engine', price = 1499 } = req.body || {};
    const origin = `${req.protocol}://${req.get('host')}`;
    const params = new URLSearchParams({
      mode: 'subscription',
      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancelled`,
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][product_data][name]': `Aetheris AI - ${plan}`,
      'line_items[0][price_data][unit_amount]': String(Math.round(Number(price) * 100)),
      'line_items[0][price_data][recurring][interval]': 'month',
      'line_items[0][quantity]': '1'
    });
    const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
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
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return res.status(400).json({ error: 'Configure SMTP_USER and SMTP_PASS in Render to send real emails.' });
  }
  try {
    const emailBody = await askAI(`Write a short, polite 3-sentence outreach email to ${companyName} offering AI customer support automation.`);
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({ from: process.env.SMTP_USER, to: toEmail, subject: `Automation idea for ${companyName}`, text: emailBody });
    res.json({ status: 'sent', toEmail, preview: emailBody });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/webhook/payment', (req, res) => {
  const amount = Number(req.body?.amount || 499);
  state.mrr += amount;
  res.json({ received: true, updatedMrr: state.mrr });
});

app.get('/api/status', (req, res) => {
  res.json({ status: 'ok', aiConfigured: Boolean(OPENAI_API_KEY || GEMINI_API_KEY), stripeConfigured: Boolean(STRIPE_SECRET_KEY), agents: state.agents, leadsCount: state.leads.length, mrr: state.mrr });
});

app.listen(PORT, () => console.log(`Aetheris AI running on port ${PORT}`));
