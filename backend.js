const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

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
    ownerId: { type: String, unique: true, sparse: true }, 
    role: { type: String, default: "developer" } 
}, { timestamps: true }));

const Message = mongoose.model('Message', new mongoose.Schema({
    sender: String, receiver: String, text: String, type: String, mediaUrl: String, status: String, reactions: Array
}, { timestamps: true }));

const AppSchema = new mongoose.Schema({
    appName: { type: String, required: true, unique: true },
    appSecret: { type: String, required: true },
    version: { type: String, default: "1.0" },
    ownerId: { type: String, required: true }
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

// === Auth APIs ===
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (await User.findOne({ username })) return res.status(400).json({ error: 'Username taken' });
        const hashedPassword = await bcrypt.hash(password, 10);
        const newOwnerId = 'OWNER-' + crypto.randomBytes(4).toString('hex').toUpperCase();
        await new User({ username, password: hashedPassword, ownerId: newOwnerId }).save();
        res.status(201).json({ message: 'Account created' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        if (!user || !(await bcrypt.compare(password, user.password))) return res.status(400).json({ error: 'Invalid credentials' });
        
        // Fallback: If old account doesn't have ownerId, create one now
        if (!user.ownerId) {
            user.ownerId = 'OWNER-' + crypto.randomBytes(4).toString('hex').toUpperCase();
            await user.save();
        }

        const token = jwt.sign({ username: user.username, ownerId: user.ownerId }, JWT_SECRET, { expiresIn: '1d' });
        res.json({ token, username: user.username, ownerId: user.ownerId });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// === AUTH MANAGER APIS ===
app.get('/api/auth/apps/:ownerId', async (req, res) => {
    try {
        const apps = await AppModel.find({ ownerId: req.params.ownerId });
        res.json(apps);
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/auth/create-app', async (req, res) => {
    try {
        const { appName, ownerId } = req.body;
        if (!ownerId) return res.status(400).json({ error: 'Owner ID missing. Please re-login.' });
        
        const appSecret = crypto.randomBytes(16).toString('hex');
        const newApp = await new AppModel({ appName, appSecret, ownerId }).save();
        res.json({ message: 'App created!', app: newApp });
    } catch (err) { 
        console.log(err);
        res.status(400).json({ error: 'App name already taken.' }); 
    }
});

app.post('/api/auth/generate-keys', async (req, res) => {
    try {
        const { appName, quantity, durationDays } = req.body;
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
        await License.updateOne({ key }, { hwid: null, status: 'unused', expiresAt: null });
        res.json({ message: 'HWID Reset successful' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/auth/delete-key', async (req, res) => {
    try {
        await License.deleteOne({ key: req.body.key });
        res.json({ message: 'Key deleted' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// === CLIENT APP AUTHENTICATION ===
app.post('/api/auth/client-login', async (req, res) => {
    try {
        const { appName, key, hwid } = req.body;
        const license = await License.findOne({ appName, key });
        
        if (!license) return res.status(404).json({ status: "error", message: "Invalid License Key" });
        if (license.status === 'banned') return res.status(403).json({ status: "error", message: "This key is banned" });

        if (license.hwid === null) {
            license.hwid = hwid;
            license.status = 'active';
            license.expiresAt = new Date(Date.now() + license.durationDays * 24 * 60 * 60 * 1000);
            await license.save();
        } else if (license.hwid !== hwid) {
            return res.status(403).json({ status: "error", message: "HWID Mismatch. Locked to another PC." });
        }

        if (license.expiresAt && new Date() > license.expiresAt) {
            return res.status(403).json({ status: "error", message: "License expired" });
        }

        res.json({ status: "success", message: "Authenticated!", expiresAt: license.expiresAt });
    } catch (err) { res.status(500).json({ status: "error", message: "Server error" }); }
});

// Socket.io
io.on('connection', (socket) => {
    socket.on('userConnected', (username) => { io.emit('updateUserList', [username]); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 SERVER on port ${PORT}`));
