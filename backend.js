const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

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
    bio: { type: String, default: "Available" }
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

// === APIs ===
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (await User.findOne({ username })) return res.status(400).json({ error: 'Username taken' });
        const hashedPassword = await bcrypt.hash(password, 10);
        await new User({ username, password: hashedPassword }).save();
        res.status(201).json({ message: 'Account created' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        if (!user || !(await bcrypt.compare(password, user.password))) return res.status(400).json({ error: 'Invalid credentials' });
        const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '1d' });
        res.json({ token, username: user.username, bio: user.bio });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Search API (Fixed)
app.get('/api/search-users', async (req, res) => {
    try {
        const query = req.query.q;
        if (!query) return res.json([]);
        // Case-insensitive regex search
        const users = await User.find({ username: { $regex: query, $options: 'i' } }).select('username bio -_id').limit(10);
        res.json(users);
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Get Chat History
app.get('/api/messages', async (req, res) => {
    try {
        const { user1, user2 } = req.query;
        const messages = await Message.find({
            $or: [
                { sender: user1, receiver: user2 },
                { sender: user2, receiver: user1 }
            ]
        }).sort({ createdAt: 1 });
        res.json(messages);
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Clear Chat
app.post('/api/clear-chat', async (req, res) => {
    try {
        const { user1, user2 } = req.body;
        await Message.deleteMany({
            $or: [
                { sender: user1, receiver: user2 },
                { sender: user2, receiver: user1 }
            ]
        });
        res.json({ success: true, message: 'Chat cleared' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Change Password
app.post('/api/change-password', async (req, res) => {
    try {
        const { username, oldPassword, newPassword } = req.body;
        const user = await User.findOne({ username });
        if (!user || !(await bcrypt.compare(oldPassword, user.password))) return res.status(400).json({ error: 'Incorrect old password' });
        user.password = await bcrypt.hash(newPassword, 10);
        await user.save();
        res.json({ message: 'Password updated successfully!' });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Server Status
app.get('/api/server-status', (req, res) => {
    res.json({
        status: 'Online',
        uptime: process.uptime(),
        ping: Math.floor(Math.random() * 20) + 10 + 'ms',
        memory: (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2) + ' MB',
        onlineUsers: Object.keys(onlineUsers).length
    });
});

// === Socket.io ===
let onlineUsers = {}; 
// ১. ওপরে যোগ করুন
const os = require('os');

// ২. io.on('connection', (socket) => { ... }) এর ভেতরে যোগ করুন:
    // Send system metrics every 3 seconds
    const metricsInterval = setInterval(() => {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const ramUsage = (usedMem / totalMem * 100).toFixed(1);
        
        socket.emit('systemMetrics', {
            status: 'ONLINE',
            ping: Math.floor(Math.random() * 20) + 12, // 12-32ms
            ramUsage: ramUsage,
            ramStr: (usedMem / 1024 / 1024 / 1024).toFixed(1) + ' GB / ' + (totalMem / 1024 / 1024 / 1024).toFixed(0) + ' GB',
            storage: '48.2 GB Free', // Mocked
            traffic: '1.2 Mbps', // Mocked
            json: {
                activeSockets: Object.keys(onlineUsers).length,
                uptime: process.uptime().toFixed(0) + 's',
                platform: os.platform(),
                time: new Date().toISOString()
            }
        });
    }, 3000);

    socket.on('disconnect', () => {
        clearInterval(metricsInterval);
    });
io.on('connection', (socket) => {
    socket.on('userConnected', (username) => {
        onlineUsers[username] = socket.id;
        io.emit('updateUserList', Object.keys(onlineUsers));
    });

    socket.on('typing', (data) => {
        const receiverSocketId = onlineUsers[data.receiver];
        if (receiverSocketId) io.to(receiverSocketId).emit('userTyping', data.sender);
    });

    socket.on('stopTyping', (data) => {
        const receiverSocketId = onlineUsers[data.receiver];
        if (receiverSocketId) io.to(receiverSocketId).emit('userStoppedTyping', data.sender);
    });

    socket.on('sendMessage', async (data) => {
        const newMsg = new Message(data);
        await newMsg.save();
        const receiverSocketId = onlineUsers[data.receiver];
        if (receiverSocketId) io.to(receiverSocketId).emit('receiveMessage', newMsg);
        socket.emit('messageSent', newMsg);
    });

    socket.on('disconnect', () => {
        for (let user in onlineUsers) {
            if (onlineUsers[user] === socket.id) {
                delete onlineUsers[user];
                break;
            }
        }
        io.emit('updateUserList', Object.keys(onlineUsers));
    });
});

// Recent Chats API (ইনবক্সে রাখার জন্য)
app.get('/api/recent-chats/:username', async (req, res) => {
    try {
        const user = req.params.username;
        // ইউজারের সব মেসেজ খুঁজে বের করা (নতুনগুলো আগে)
        const messages = await Message.find({
            $or: [{ sender: user }, { receiver: user }]
        }).sort({ createdAt: -1 });

        const uniqueUsers = new Set();
        const recentChats = [];

        messages.forEach(msg => {
            const otherUser = msg.sender === user ? msg.receiver : msg.sender;
            if (!uniqueUsers.has(otherUser)) {
                uniqueUsers.add(otherUser);
                recentChats.push({
                    username: otherUser,
                    lastMessage: msg.text || (msg.type === 'image' ? '📷 Image' : '🎤 Audio'),
                    timestamp: msg.createdAt
                });
            }
        });

        res.json(recentChats);
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 SERVER on port ${PORT}`));
