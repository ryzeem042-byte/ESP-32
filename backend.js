
// backend.js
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
const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname)); // index.html সার্ভ করার জন্য

// === MongoDB কানেকশন ===
// এখানে আপনার Render-এর MongoDB URI ব্যবহার করুন
const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/chatDB?retryWrites=true&w=majority';

mongoose.connect(MONGO_URI)
    .then(() => console.log('✅ MongoDB Connected'))
    .catch(err => console.log('❌ DB Error: ', err));

const JWT_SECRET = 'super_secret_neon_key_123';

// === ডাটাবেস মডেল ===
const User = mongoose.model('User', new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    password: { type: String, required: true }
}, { timestamps: true }));

const Message = mongoose.model('Message', new mongoose.Schema({
    sender: { type: String, required: true },
    receiver: { type: String, required: true },
    text: { type: String, required: true }
}, { timestamps: true }));

// === Auth API ===
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        const existing = await User.findOne({ username });
        if (existing) return res.status(400).json({ error: 'Username already exists' });

        const hashedPassword = await bcrypt.hash(password, 10);
        const user = new User({ username, password: hashedPassword });
        await user.save();
        res.status(201).json({ message: 'Account created successfully!' });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        if (!user) return res.status(400).json({ error: 'Invalid credentials' });

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ error: 'Invalid credentials' });

        const token = jwt.sign({ id: user._id, username: user.username }, JWT_SECRET, { expiresIn: '1d' });
        res.json({ token, username: user.username });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// === Socket.io রিয়েলটাইম লজিক ===
let onlineUsers = {}; // { username: socketId }

io.on('connection', (socket) => {
    console.log('🔌 Connected:', socket.id);

    // ইউজার কানেক্ট হলে
    socket.on('userConnected', (username) => {
        onlineUsers[username] = socket.id;
        io.emit('updateUserList', Object.keys(onlineUsers));
    });

    // মেসেজ পাঠালে
    socket.on('sendMessage', async (data) => {
        const { sender, receiver, text } = data;
        
        // ডাটাবেসে সেভ
        const newMsg = new Message({ sender, receiver, text });
        await newMsg.save();

        // রিসিভার অনলাইনে থাকলে তার কাছে পাঠানো
        const receiverSocketId = onlineUsers[receiver];
        if (receiverSocketId) {
            io.to(receiverSocketId).emit('receiveMessage', newMsg);
        }
        
        // নিজের স্ক্রিনেও মেসেজটি দেখানোর জন্য
        socket.emit('messageSent', newMsg);
    });

    // ডিসকানেক্ট হলে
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

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
