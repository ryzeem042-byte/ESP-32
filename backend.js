const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto'); // কি জেনারেট করার জন্য

require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" }, maxHttpBufferSize: 1e8 });

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname));

const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/funkotDB?retryWrites=true&w=majority';

mongoose.connect(MONGO_URI).then(() => console.log('✅ DB Connected')).catch(err => console.log(err));

const JWT_SECRET = 'super_secret_funkot_key_123';

// === Schemas ===
const User = mongoose.model('User', new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    bio: { type: String, default: "Available" },
    role: { type: String, default: "user" } // 'user' or 'developer'
}, { timestamps: true }));

const Message = mongoose.model('Message', new mongoose.Schema({
    sender: { type: String, required: true },
    receiver: { type: String, required: true },
    text: { type: String, default: '' },
    type: { type: String, enum: ['text', 'image', 'audio'], default: 'text' },
    mediaUrl: { type: String, default: '' },
    status: { type: String, enum: ['sent', 'delivered'], default: 'sent' },
    reactions: { type: Array, default: [] }
}, { timestamps: true }));

// Auth System Schemas
const AppSchema = new mongoose.Schema({
    appName: { type: String, required: true, unique: true },
    appSecret: { type: String, required: true },
    version: { type: String, default: "1.0" },
    owner: { type: String, required: true }
});
const AppModel = mongoose.model('App', AppSchema);

const LicenseSchema = new mongoose.Schema({
    appName: { type: String, required: true },
    key: { type: String, required: true, unique: true },
    hwid: { type: String, default: null },
    durationDays: { type: Number, default: 30 },
    expiresAt: { type: Date, default: null },
    status: { type: String, enum: ['active', 'banned', 'unused'], default: 'unused' }
}, { timestamps: true });
const License = mongoose.model('License', LicenseSchema);


// === Chat APIs ===
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (await User.findOne({ username })) return res.status(400).json({ error: 'Username taken' });
        const hashedPassword = await bcrypt.hash(password, 10);
        // First user is dev, others are users
        const isFirstUser = (await User.countDocuments()) === 0;
        await new User({ username, password: hashedPassword, role: isFirstUser ? 'developer' : 'user' }).save();
        res.status(201).json({ message: 'Account created' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        if (!user || !(await bcrypt.compare(password, user.password))) return res.status(400).json({ error: 'Invalid credentials' });
        const token = jwt.sign({ username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '1d' });
        res.json({ token, username: user.username, bio: user.bio, role: user.role });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// ... (Keep the rest of the Chat APIs: change-password, update-profile, search-users, messages, clear-chat, server-status) ...

// === Auth System APIs (Developer Side) ===
app.post('/api/auth/create-app', async (req, res) => {
    try {
        const { appName, owner } = req.body;
        const appSecret = crypto.randomBytes(16).toString('hex');
        await new AppModel({ appName, appSecret, owner }).save();
        res.json({ message: 'App created!', appSecret });
    } catch (err) { res.status(400).json({ error: 'App name might be taken.' }); }
});

app.post('/api/auth/generate-keys', async (req, res) => {
    try {
        const { appName, quantity, durationDays, owner } = req.body;
        const keys = [];
        for(let i=0; i<quantity; i++){
            const key = `${appName.toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
            await new License({ appName, key, durationDays }).save();
            keys.push(key);
        }
        res.json({ message: 'Keys generated!', keys });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/auth/keys/:appName', async (req, res) => {
    try {
        const keys = await License.find({ appName: req.params.appName }).sort({ createdAt: -1 });
        res.json(keys);
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/auth/reset-hwid', async (req, res) => {
    try {
        const { key } = req.body;
        await License.updateOne({ key }, { hwid: null, status: 'unused' });
        res.json({ message: 'HWID Reset successful' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// === CLIENT APP AUTHENTICATION API (For C++, Python, etc.) ===
app.post('/api/auth/client-login', async (req, res) => {
    try {
        const { appName, key, hwid } = req.body;
        
        const license = await License.findOne({ appName, key });
        if (!license) return res.status(404).json({ status: "error", message: "Invalid License Key" });
        if (license.status === 'banned') return res.status(403).json({ status: "error", message: "This key is banned" });

        // HWID Logic
        if (license.hwid === null) {
            // First time use, lock to HWID
            license.hwid = hwid;
            license.status = 'active';
            license.expiresAt = new Date(Date.now() + license.durationDays * 24 * 60 * 60 * 1000);
            await license.save();
        } else if (license.hwid !== hwid) {
            return res.status(403).json({ status: "error", message: "HWID Mismatch. Key is locked to another PC." });
        }

        // Expiry check
        if (license.expiresAt && new Date() > license.expiresAt) {
            return res.status(403).json({ status: "error", message: "License expired" });
        }

        res.json({ status: "success", message: "Authenticated!", expiresAt: license.expiresAt });
    } catch (err) { res.status(500).json({ status: "error", message: "Server error" }); }
});


// ... (Keep Socket.io logic) ...

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 FUNKOT SERVER on port ${PORT}`));
