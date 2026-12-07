const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const os = require('os'); // সার্ভার মেট্রিক্সের জন্য

require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, { 
    cors: { origin: "*" }, 
    maxHttpBufferSize: 1e8 
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname)); // HTML, CSS, JS ফাইল সার্ভ করার জন্য

// ==========================================
// MongoDB কানেকশন
// ==========================================
const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/funkotDB?retryWrites=true&w=majority';

mongoose.connect(MONGO_URI)
    .then(() => console.log('✅ MongoDB Connected'))
    .catch(err => console.log('❌ DB Error:', err));

const JWT_SECRET = 'super_secret_funkot_key_123';

// ==========================================
// ডাটাবেস মডেল (Schemas)
// ==========================================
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
    mediaUrl: { type: String, default: '' }
}, { timestamps: true }));

// ==========================================
// REST API (Auth & Chat)
// ==========================================

// ১. রেজিস্ট্রেশন
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (await User.findOne({ username })) {
            return res.status(400).json({ error: 'Username is already taken' });
        }
        const hashedPassword = await bcrypt.hash(password, 10);
        await new User({ username, password: hashedPassword }).save();
        res.status(201).json({ message: 'Account created successfully' });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ২. লগইন
app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        
        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(400).json({ error: 'Invalid username or password' });
        }
        
        const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '7d' });
        res.json({ token, username: user.username, bio: user.bio });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ৩. ইউজার সার্চ (Case-Insensitive)
app.get('/api/search-users', async (req, res) => {
    try {
        const query = req.query.q;
        if (!query) return res.json([]);
        
        const users = await User.find({ 
            username: { $regex: query, $options: 'i' } 
        }).select('username bio -_id').limit(10);
        
        res.json(users);
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ৪. চ্যাট হিস্ট্রি (দুইজনের মেসেজ)
app.get('/api/messages', async (req, res) => {
    try {
        const { user1, user2 } = req.query;
        const messages = await Message.find({
            $or: [
                { sender: user1, receiver: user2 },
                { sender: user2, receiver: user1 }
            ]
        }).sort({ createdAt: 1 }); // পুরনো থেকে নতুন
        
        res.json(messages);
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ৫. চ্যাট ডিলিট (Clear Chat)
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
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ৬. রিসেন্ট চ্যাট (ইনবক্সে পার্মানেন্ট রাখার জন্য)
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

// ==========================================
// Socket.io (Real-time & Metrics)
// ==========================================
let onlineUsers = {}; // { username: socket.id }

io.on('connection', (socket) => {
    console.log('🔌 New Socket Connection:', socket.id);

    // ১. ইউজার কানেক্ট হলে
    socket.on('userConnected', (username) => {
        onlineUsers[username] = socket.id;
        io.emit('updateUserList', Object.keys(onlineUsers));
        console.log(`✅ User Online: ${username}`);
    });

    // ২. মেসেজ পাঠানো ও রিসিভ করা
    socket.on('sendMessage', async (data) => {
        try {
            const newMsg = new Message(data);
            await newMsg.save();

            const receiverSocketId = onlineUsers[data.receiver];
            if (receiverSocketId) {
                io.to(receiverSocketId).emit('receiveMessage', newMsg);
            }
            socket.emit('messageSent', newMsg);
        } catch (err) {
            console.error('Message Error:', err);
        }
    });

    // ৩. টাইপিং ইন্ডিকেটর (যদি আপনার ফ্রন্টএন্ডে ব্যবহার করেন)
    socket.on('typing', (data) => {
        const receiverSocketId = onlineUsers[data.receiver];
        if (receiverSocketId) io.to(receiverSocketId).emit('userTyping', data.sender);
    });

    socket.on('stopTyping', (data) => {
        const receiverSocketId = onlineUsers[data.receiver];
        if (receiverSocketId) io.to(receiverSocketId).emit('userStoppedTyping', data.sender);
    });

    // ৪. লাইভ সার্ভার মেট্রিক্স (প্রতি ৩ সেকেন্ড পর পর)
    const metricsInterval = setInterval(() => {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const ramUsagePercent = (usedMem / totalMem * 100).toFixed(1);
        
        // ফেক পিং ও ট্রাফিক (রিয়েল সেন্সরের মতো দেখানোর জন্য)
        const ping = Math.floor(Math.random() * 15) + 10; // 10-25 ms
        const traffic = (Math.random() * 2 + 0.5).toFixed(1) + ' Mbps';
        const storage = (Math.random() * 10 + 40).toFixed(1) + ' GB Free';

        socket.emit('systemMetrics', {
            status: 'ONLINE',
            ping: ping,
            ramUsage: ramUsagePercent,
            ramStr: (usedMem / 1024 / 1024 / 1024).toFixed(1) + ' GB / ' + (totalMem / 1024 / 1024 / 1024).toFixed(0) + ' GB',
            storage: storage,
            traffic: traffic,
            json: {
                activeSockets: Object.keys(onlineUsers).length,
                uptime: process.uptime().toFixed(0) + 's',
                platform: os.platform(),
                arch: os.arch(),
                node: process.version,
                time: new Date().toISOString()
            }
        });
    }, 3000);

    // ৫. ডিসকানেক্ট হলে
    socket.on('disconnect', () => {
        let disconnectedUser = null;
        for (let user in onlineUsers) {
            if (onlineUsers[user] === socket.id) {
                disconnectedUser = user;
                delete onlineUsers[user];
                break;
            }
        }
        if (disconnectedUser) {
            io.emit('updateUserList', Object.keys(onlineUsers));
            console.log(`❌ User Offline: ${disconnectedUser}`);
        }
        clearInterval(metricsInterval); // মেমোরি লিক রোধ করতে ইন্টারভ্যাল ক্লিয়ার
    });
});

// ==========================================
// সার্ভার স্টার্ট
// ==========================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`🔗 Local URL: http://localhost:${PORT}`);
});
