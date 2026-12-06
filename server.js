const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { MongoClient } = require('mongodb');

// ============ CONFIG ============
const PORT         = process.env.PORT || 3000;
const MONGO_URI    = process.env.MONGO_URI;
const DB_NAME      = process.env.DB_NAME || 'incubatorDB';
const ESP32_SECRET = process.env.ESP32_SECRET || 'change-me';

if (!MONGO_URI) {
  console.error('❌ MONGO_URI environment variable is required');
  process.exit(1);
}

// ============ APP ============
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ============ DB ============
let db;
async function connectDB() {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  db = client.db(DB_NAME);
  console.log('✅ MongoDB connected');
}

// ============ CLIENTS ============
const clients = {
  dashboards: new Set(),
  esp32: new Set()
};

// ============ WEBSOCKET ============
wss.on('connection', async (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const role = url.searchParams.get('role');
  const token = url.searchParams.get('token');

  // ---------- ESP32 ----------
  if (role === 'esp32') {
    if (token !== ESP32_SECRET) {
      ws.close(1008, 'Unauthorized');
      return;
    }
    clients.esp32.add(ws);
    console.log(`🔌 ESP32 connected. Total: ${clients.esp32.size}`);

    // Send saved settings on connect
    try {
      const doc = await db.collection('incubator').findOne({ type: 'incubator_settings' });
      if (doc) {
        const { _id, type, updatedAt, ...data } = doc;
        ws.send(JSON.stringify({ type: 'settings', data }));
      }
    } catch (e) { console.error(e); }

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.type === 'sensor_data' || msg.type === 'relay_state') {
          await db.collection('incubator').updateOne(
            { type: 'incubator_settings' },
            { $set: { ...msg.data, updatedAt: new Date() } },
            { upsert: true }
          );
          broadcast('dashboards', { type: msg.type, data: msg.data });
        }
      } catch (e) { console.error('ESP32 msg error:', e.message); }
    });

    ws.on('close', () => {
      clients.esp32.delete(ws);
      console.log(`❌ ESP32 disconnected. Total: ${clients.esp32.size}`);
    });
    ws.on('error', () => clients.esp32.delete(ws));
    return;
  }

  // ---------- DASHBOARD ----------
  if (role === 'dashboard') {
    clients.dashboards.add(ws);
    console.log(`🖥️  Dashboard connected. Total: ${clients.dashboards.size}`);

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.type === 'get_state') {
          const doc = await db.collection('incubator').findOne({ type: 'incubator_settings' });
          if (doc) {
            const { _id, type, updatedAt, ...data } = doc;
            ws.send(JSON.stringify({ type: 'sensor_data', data }));
            ws.send(JSON.stringify({ type: 'settings', data }));
          }
        }

        else if (msg.type === 'command') {
          if (msg.action === 'update_settings') {
            await db.collection('incubator').updateOne(
              { type: 'incubator_settings' },
              { $set: { ...msg.data, updatedAt: new Date() } },
              { upsert: true }
            );
            broadcast('esp32', { type: 'settings', data: msg.data });
            broadcast('dashboards', { type: 'settings_update', data: msg.data });
            ws.send(JSON.stringify({ type: 'ack', message: '✅ Settings sent to ESP32' }));
          }

          else if (msg.action === 'relay') {
            // Forward to ESP32 immediately
            broadcast('esp32', { type: 'relay_command', relay: msg.relay, state: msg.state });
            ws.send(JSON.stringify({ type: 'ack', message: `${msg.relay} → ${msg.state.toUpperCase()}` }));
          }
        }
      } catch (e) { console.error('Dashboard msg error:', e.message); }
    });

    ws.on('close', () => {
      clients.dashboards.delete(ws);
      console.log(`❌ Dashboard disconnected. Total: ${clients.dashboards.size}`);
    });
    ws.on('error', () => clients.dashboards.delete(ws));
    return;
  }

  ws.close(1008, 'Invalid role');
});

function broadcast(group, message) {
  const payload = JSON.stringify(message);
  clients[group].forEach(client => {
    if (client.readyState === 1) {
      try { client.send(payload); } catch (e) { /* ignore */ }
    }
  });
}

// ============ UPGRADE HANDLER ============
server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

// ============ HEALTH CHECK ============
app.get('/health', (_, res) => res.json({
  ok: true,
  esp32: clients.esp32.size,
  dashboards: clients.dashboards.size
}));

// ============ START ============
connectDB()
  .then(() => {
    server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
  })
  .catch(err => {
    console.error('❌ DB connection failed:', err);
    process.exit(1);
  });
