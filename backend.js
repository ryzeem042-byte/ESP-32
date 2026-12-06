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

// === Schema ===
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

// Settings APIs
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

app.post('/api/update-profile', async (req, res) => {
    try {
        const { username, newUsername, bio } = req.body;
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ error: 'User not found' });

        if (newUsername && newUsername !== username) {
            if (await User.findOne({ username: newUsername })) return res.status(400).json({ error: 'New username already taken' });
            user.username = newUsername;
        }
        if (bio !== undefined) user.bio = bio;

        await user.save();
        // নোট: নাম চেঞ্জ হলে টোকেন ইস্যু হতে পারে, তবে সিম্পলিসিটির জন্য আমরা ক্লায়েন্টে হ্যান্ডেল করব
        res.json({ message: 'Profile updated!', newUsername: user.username });
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// Server Status API
app.get('/api/server-status', (req, res) => {
    res.json({
        status: 'Online',
        uptime: process.uptime(),
        ping: Math.floor(Math.random() * 20) + 10 + 'ms',
        memory: (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2) + ' MB',
        onlineUsers: Object.keys(onlineUsers).length
    });
});

// Search API
app.get('/api/search-users', async (req, res) => {
    try {
        const query = req.query.q;
        if (!query) return res.json([]);
        const users = await User.find({ username: { $regex: query, $options: 'i' } }).select('username bio -_id').limit(10);
        res.json(users);
    } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

// === Socket.io ===
let onlineUsers = {}; 

io.on('connection', (socket) => {
    socket.on('userConnected', (username) => {
        onlineUsers[username] = socket.id;
        io.emit('updateUserList', Object.keys(onlineUsers));
    });

    socket.on('sendMessage', async (data) => {
        const newMsg = new Message(data);
        await newMsg.save();
        const receiverSocketId = onlineUsers[data.receiver];
        if (receiverSocketId) io.to(receiverSocketId).emit('receiveMessage', newMsg);
        socket.emit('messageSent', newMsg);
    });

    socket.on('addReaction', async (data) => {
        const msg = await Message.findById(data.messageId);
        if (msg) {
            msg.reactions = msg.reactions.filter(r => r.user !== data.username);
            if (data.emoji) msg.reactions.push({ user: data.username, emoji: data.emoji });
            await msg.save();
            io.emit('reactionUpdated', { messageId: msg._id, reactions: msg.reactions });
        }
    });

    socket.on('disconnect', () => {
        for (let user in onlineUsers) {
            if (onlineUsers[user] === socket.id) delete onlineUsers[user];
        }
        io.emit('updateUserList', Object.keys(onlineUsers));
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 FUNKOT SERVER on port ${PORT}`));
