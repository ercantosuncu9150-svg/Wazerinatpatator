const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const axios = require('axios');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Demo API bilgileri
const DEMO_API = {
  id: 2040,
  hash: 'b18441a1ff607e10a989891a5462e627'
};

// Veri depolama
const DATA_DIR = './data';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');

let sessions = {};
let messages = [];
let accounts = {};
let activeClients = {};
let processingStatus = {};
let pendingCodes = {};
let pending2FA = {};
let messageInterval = null;

// Veri yükleme
function loadData() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      sessions = JSON.parse(fs.readFileSync(SESSIONS_FILE));
    }
    if (fs.existsSync(MESSAGES_FILE)) {
      messages = JSON.parse(fs.readFileSync(MESSAGES_FILE));
    }
    if (fs.existsSync(ACCOUNTS_FILE)) {
      accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE));
    }
  } catch (error) {
    console.error('Veri yükleme hatası:', error);
  }
}

function saveData() {
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(messages, null, 2));
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
  } catch (error) {
    console.error('Veri kaydetme hatası:', error);
  }
}

loadData();

// Telegram istemcisi oluşturma
async function createClient(phoneNumber) {
  const sessionKey = phoneNumber.replace(/[^0-9]/g, '');
  const session = new StringSession(sessions[sessionKey] || '');
  
  const client = new TelegramClient(
    session,
    DEMO_API.id,
    DEMO_API.hash,
    {
      connectionRetries: 5,
      useWSS: true,
      timeout: 30,
      floodSleepThreshold: 60
    }
  );

  try {
    await client.start({
      phoneNumber: async () => phoneNumber,
      password: async () => {
        return new Promise((resolve) => {
          pending2FA[sessionKey] = resolve;
          io.emit('request_2fa', { sessionKey });
        });
      },
      phoneCode: async () => {
        return new Promise((resolve) => {
          pendingCodes[sessionKey] = resolve;
          io.emit('request_code', { sessionKey });
        });
      },
      onError: (err) => console.log('Hata:', err)
    });

    if (client.session.save() !== sessions[sessionKey]) {
      sessions[sessionKey] = client.session.save();
      saveData();
    }

    const me = await client.getMe();
    accounts[sessionKey] = {
      phone: phoneNumber,
      username: me.username || 'No username',
      firstName: me.firstName || '',
      lastName: me.lastName || '',
      id: me.id,
      isActive: true,
      createdAt: new Date().toISOString()
    };
    saveData();

    return client;
  } catch (error) {
    console.error('Client oluşturma hatası:', error);
    throw error;
  }
}

// Mesaj gönderme
async function sendMessageWithTyping(client, chatId, message) {
  try {
    // Typing efekti
    await client.sendMessage(chatId, {
      message: '✏️ Yazıyor...',
    });
    
    // Gerçek mesajı gönder
    await client.sendMessage(chatId, {
      message: message,
    });
    
    return true;
  } catch (error) {
    console.error('Mesaj gönderme hatası:', error);
    return false;
  }
}

// Mesajları işleme
async function processMessages() {
  const pendingMessages = messages.filter(m => m.status === 'pending');
  
  for (const msg of pendingMessages) {
    const sessionKey = msg.phone.replace(/[^0-9]/g, '');
    
    // Hesap aktif mi kontrol et
    if (!accounts[sessionKey] || !accounts[sessionKey].isActive) {
      msg.status = 'failed';
      msg.error = 'Hesap aktif değil';
      saveData();
      continue;
    }

    // Client var mı kontrol et
    let client = activeClients[sessionKey];
    if (!client) {
      try {
        client = await createClient(msg.phone);
        activeClients[sessionKey] = client;
      } catch (error) {
        msg.status = 'failed';
        msg.error = 'Client oluşturulamadı: ' + error.message;
        saveData();
        continue;
      }
    }

    // Typing efekti gönder
    io.emit('typing', { phone: msg.phone, chatId: msg.chatId });
    
    // Mesajı gönder
    const success = await sendMessageWithTyping(client, msg.chatId, msg.content);
    
    if (success) {
      msg.status = 'sent';
      msg.sentAt = new Date().toISOString();
      io.emit('message_sent', { phone: msg.phone, message: msg });
    } else {
      msg.status = 'failed';
      msg.error = 'Gönderim başarısız';
      io.emit('message_error', { phone: msg.phone, message: msg });
    }
    
    saveData();
    
    // Mesaj gecikmesi
    const delay = (msg.delay || 5) * 1000;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

// Keep Alive
setInterval(() => {
  const url = process.env.RENDER_EXTERNAL_URL || 'https://your-app.onrender.com';
  axios.get(url).catch(() => {});
  console.log('Keep alive ping at:', new Date().toISOString());
}, 8000);

// HTML Arayüzü
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html>
<head>
    <title>Telegram UserBot</title>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <script src="/socket.io/socket.io.js"></script>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { 
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
            background: #0a0e17; 
            color: #e0e0e0; 
            padding: 20px;
            min-height: 100vh;
        }
        .container { max-width: 1400px; margin: 0 auto; }
        h1 { 
            color: #00d4ff; 
            margin-bottom: 25px; 
            font-size: 28px;
            display: flex;
            align-items: center;
            gap: 15px;
        }
        h1 small { font-size: 14px; color: #666; font-weight: normal; }
        .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
        @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
        
        .card { 
            background: #111927; 
            border-radius: 12px; 
            padding: 20px; 
            border: 1px solid #1a2a3a;
            margin-bottom: 20px;
        }
        .card h3 { 
            color: #00d4ff; 
            margin-bottom: 15px; 
            font-size: 15px; 
            text-transform: uppercase; 
            letter-spacing: 1px;
        }
        
        .input-group { 
            display: flex; 
            gap: 10px; 
            margin-bottom: 10px; 
            flex-wrap: wrap; 
        }
        .input-group input, 
        .input-group select, 
        .input-group textarea { 
            flex: 1; 
            min-width: 120px; 
            padding: 10px 12px; 
            background: #0a0e17; 
            border: 1px solid #1a2a3a; 
            border-radius: 6px; 
            color: #e0e0e0;
            font-size: 14px;
            transition: border-color 0.3s;
        }
        .input-group input:focus,
        .input-group select:focus,
        .input-group textarea:focus {
            outline: none;
            border-color: #00d4ff;
        }
        .input-group textarea { min-height: 60px; resize: vertical; }
        
        .btn {
            padding: 10px 20px;
            border: none;
            border-radius: 6px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 500;
            transition: all 0.3s;
        }
        .btn-primary { background: #00d4ff; color: #000; }
        .btn-primary:hover { background: #00b8e6; transform: translateY(-1px); }
        .btn-success { background: #00ff88; color: #000; }
        .btn-success:hover { background: #00cc66; transform: translateY(-1px); }
        .btn-danger { background: #ff3355; color: #fff; }
        .btn-danger:hover { background: #cc0022; transform: translateY(-1px); }
        .btn-warning { background: #ffaa00; color: #000; }
        .btn-warning:hover { background: #cc8800; transform: translateY(-1px); }
        .btn-sm { padding: 5px 12px; font-size: 12px; }
        .btn-block { width: 100%; margin-top: 5px; }
        
        .status-dot { 
            display: inline-block; 
            width: 8px; 
            height: 8px; 
            border-radius: 50%; 
            margin-right: 8px;
        }
        .status-online { background: #00ff88; }
        .status-offline { background: #ff3355; }
        .status-waiting { background: #ffaa00; }
        
        .account-item {
            background: #0a0e17;
            padding: 10px 14px;
            margin: 5px 0;
            border-radius: 6px;
            display: flex;
            justify-content: space-between;
            align-items: center;
            border-left: 3px solid #00d4ff;
        }
        .account-item .info { display: flex; align-items: center; gap: 10px; }
        .account-item .username { color: #666; font-size: 12px; }
        
        .message-list { max-height: 400px; overflow-y: auto; }
        .message-item {
            background: #0a0e17;
            padding: 12px 14px;
            margin: 5px 0;
            border-radius: 6px;
            border-left: 3px solid #00d4ff;
        }
        .message-item .meta {
            font-size: 12px;
            color: #666;
            margin-top: 5px;
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
        }
        .badge {
            padding: 2px 8px;
            border-radius: 4px;
            font-size: 11px;
            font-weight: 500;
        }
        .badge-pending { background: #ffaa00; color: #000; }
        .badge-sent { background: #00ff88; color: #000; }
        .badge-failed { background: #ff3355; color: #fff; }
        
        .typing-indicator { 
            color: #00d4ff; 
            font-style: italic; 
            animation: blink 1s infinite;
        }
        @keyframes blink { 50% { opacity: 0.3; } }
        
        .status-log {
            max-height: 150px;
            overflow-y: auto;
            font-size: 13px;
            color: #888;
            background: #0a0e17;
            padding: 10px;
            border-radius: 6px;
            font-family: 'Courier New', monospace;
        }
        .status-log div { padding: 3px 0; border-bottom: 1px solid #0f1a2a; }
        
        .modal {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0,0,0,0.8);
            justify-content: center;
            align-items: center;
            z-index: 1000;
        }
        .modal.active { display: flex; }
        .modal-content {
            background: #111927;
            padding: 30px;
            border-radius: 12px;
            max-width: 400px;
            width: 90%;
            border: 1px solid #1a2a3a;
        }
        .modal-content h3 { color: #00d4ff; margin-bottom: 15px; }
        .modal-content p { color: #888; margin-bottom: 20px; }
        .modal-content input {
            width: 100%;
            padding: 10px;
            margin: 10px 0;
            background: #0a0e17;
            border: 1px solid #1a2a3a;
            border-radius: 6px;
            color: #e0e0e0;
        }
        .modal-content .btn { width: 100%; }
        
        .config-row {
            display: flex;
            gap: 10px;
            align-items: center;
            flex-wrap: wrap;
        }
        .config-row label { font-size: 13px; color: #888; }
        .config-row input {
            width: 80px;
            padding: 8px;
            background: #0a0e17;
            border: 1px solid #1a2a3a;
            border-radius: 6px;
            color: #e0e0e0;
        }
    </style>
</head>
<body>
    <div class="container">
        <h1>🤖 Telegram UserBot <small>v2.0</small></h1>
        
        <div class="grid">
            <!-- Sol Kolon -->
            <div>
                <!-- Hesap Ekleme -->
                <div class="card">
                    <h3>📱 Hesap Ekle</h3>
                    <div class="input-group">
                        <input type="text" id="phoneInput" placeholder="Telefon (örn: 905551234567)" />
                        <button class="btn btn-success" onclick="addAccount()">➕ Ekle</button>
                    </div>
                    <div id="accountsList"></div>
                </div>

                <!-- Mesaj Ekleme -->
                <div class="card">
                    <h3>✉️ Mesaj Ekle</h3>
                    <div class="input-group">
                        <select id="messageAccount"></select>
                        <input type="text" id="chatIdInput" placeholder="Chat ID" />
                    </div>
                    <div class="input-group">
                        <textarea id="messageContent" placeholder="Mesaj içeriği..."></textarea>
                    </div>
                    <div class="input-group">
                        <input type="number" id="messageDelay" placeholder="Gecikme (sn)" value="5" />
                        <button class="btn btn-primary" onclick="addMessage()">📤 Mesaj Ekle</button>
                    </div>
                </div>

                <!-- Ayarlar -->
                <div class="card">
                    <h3>⚙️ Ayarlar</h3>
                    <div class="config-row">
                        <label>Ping Aralığı:</label>
                        <input type="number" id="pingInterval" value="8" />
                        <label>Mesaj Gecikmesi:</label>
                        <input type="number" id="globalDelay" value="5" />
                        <button class="btn btn-warning" onclick="updateSettings()">💾 Kaydet</button>
                    </div>
                    <div style="margin-top:10px; display:flex; gap:10px;">
                        <button class="btn btn-success btn-block" onclick="startAll()">▶️ Tümünü Başlat</button>
                        <button class="btn btn-danger btn-block" onclick="stopAll()">⏹️ Tümünü Durdur</button>
                    </div>
                </div>
            </div>

            <!-- Sağ Kolon -->
            <div>
                <!-- Mesaj Havuzu -->
                <div class="card">
                    <h3>📋 Mesaj Havuzu <span id="messageCount" style="font-size:12px;color:#666;"></span></h3>
                    <div class="message-list" id="messageList"></div>
                </div>

                <!-- Durum -->
                <div class="card">
                    <h3>📊 Durum</h3>
                    <div class="status-log" id="statusLog"></div>
                </div>
            </div>
        </div>
    </div>

    <!-- Modal -->
    <div class="modal" id="codeModal">
        <div class="modal-content">
            <h3 id="modalTitle">📨 Kod Girişi</h3>
            <p id="modalDesc" style="color:#888;margin-bottom:15px;"></p>
            <input type="text" id="modalInput" placeholder="Kodu girin..." />
            <button class="btn btn-primary" onclick="submitCode()">✅ Onayla</button>
        </div>
    </div>

    <script>
        const socket = io();
        let pendingAction = null;

        // Socket olayları
        socket.on('request_code', (data) => {
            showModal('📨 Kod Girişi', 'Telegram\'dan gönderilen kodu girin:', 'code');
        });

        socket.on('request_2fa', (data) => {
            showModal('🔐 2FA Şifresi', 'İki faktörlü şifrenizi girin:', '2fa');
        });

        socket.on('typing', (data) => {
            addStatus('✏️ ' + data.phone + ' yazıyor... ' + data.chatId);
        });

        socket.on('message_sent', (data) => {
            addStatus('✅ Mesaj gönderildi: ' + data.message.content.substring(0,30) + '...');
            loadMessages();
        });

        socket.on('message_error', (data) => {
            addStatus('❌ Hata: ' + data.error);
            loadMessages();
        });

        socket.on('connect', () => {
            addStatus('🔗 Bağlandı');
            loadAccounts();
            loadMessages();
        });

        // Modal fonksiyonları
        function showModal(title, desc, type) {
            document.getElementById('modalTitle').textContent = title;
            document.getElementById('modalDesc').textContent = desc;
            document.getElementById('modalInput').value = '';
            document.getElementById('modalInput').placeholder = type === 'code' ? 'Kodu girin...' : '2FA şifresini girin...';
            document.getElementById('codeModal').classList.add('active');
            pendingAction = type;
        }

        function submitCode() {
            const code = document.getElementById('modalInput').value;
            if (!code) {
                alert('Lütfen kodu girin!');
                return;
            }
            
            if (pendingAction === 'code') {
                socket.emit('code_submit', code);
            } else if (pendingAction === '2fa') {
                socket.emit('2fa_submit', code);
            }
            
            document.getElementById('codeModal').classList.remove('active');
            pendingAction = null;
            addStatus('✅ Kod gönderildi');
        }

        // UI fonksiyonları
        function addStatus(message) {
            const log = document.getElementById('statusLog');
            const time = new Date().toLocaleTimeString();
            log.innerHTML += '<div>[' + time + '] ' + message + '</div>';
            log.scrollTop = log.scrollHeight;
        }

        async function addAccount() {
            const phone = document.getElementById('phoneInput').value.trim();
            if (!phone) {
                alert('Lütfen telefon numarası girin!');
                return;
            }

            try {
                addStatus('⏳ Hesap ekleniyor: ' + phone);
                const response = await fetch('/api/add_account', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone })
                });
                
                const data = await response.json();
                if (response.ok) {
                    document.getElementById('phoneInput').value = '';
                    addStatus('✅ Hesap eklendi: ' + phone);
                    loadAccounts();
                } else {
                    addStatus('❌ Hata: ' + data.error);
                }
            } catch (error) {
                addStatus('❌ Bağlantı hatası: ' + error.message);
            }
        }

        async function addMessage() {
            const account = document.getElementById('messageAccount').value;
            const chatId = document.getElementById('chatIdInput').value.trim();
            const content = document.getElementById('messageContent').value.trim();
            const delay = document.getElementById('messageDelay').value || 5;

            if (!account) {
                alert('Lütfen bir hesap seçin!');
                return;
            }
            if (!chatId) {
                alert('Lütfen Chat ID girin!');
                return;
            }
            if (!content) {
                alert('Lütfen mesaj içeriği girin!');
                return;
            }

            try {
                addStatus('⏳ Mesaj ekleniyor...');
                const response = await fetch('/api/add_message', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone: account, chatId, content, delay })
                });
                
                const data = await response.json();
                if (response.ok) {
                    document.getElementById('chatIdInput').value = '';
                    document.getElementById('messageContent').value = '';
                    addStatus('✅ Mesaj eklendi: ' + content.substring(0,30) + '...');
                    loadMessages();
                } else {
                    addStatus('❌ Hata: ' + data.error);
                }
            } catch (error) {
                addStatus('❌ Bağlantı hatası: ' + error.message);
            }
        }

        async function loadAccounts() {
            try {
                const response = await fetch('/api/accounts');
                const accounts = await response.json();
                
                const list = document.getElementById('accountsList');
                if (accounts.length === 0) {
                    list.innerHTML = '<div style="color:#666;text-align:center;padding:20px;">Henüz hesap eklenmemiş</div>';
                } else {
                    list.innerHTML = accounts.map(acc => 
                        '<div class="account-item">' +
                            '<div class="info">' +
                                '<span class="status-dot status-online"></span>' +
                                '<span>' + acc.phone + '</span>' +
                                '<span class="username">@' + acc.username + '</span>' +
                            '</div>' +
                            '<button class="btn btn-danger btn-sm" onclick="removeAccount(\'' + acc.phone + '\')">🗑️</button>' +
                        '</div>'
                    ).join('');
                }

                const select = document.getElementById('messageAccount');
                select.innerHTML = accounts.map(acc => 
                    '<option value="' + acc.phone + '">' + acc.phone + ' (@' + acc.username + ')</option>'
                ).join('');
                
                if (accounts.length === 0) {
                    select.innerHTML = '<option value="">Önce hesap ekleyin</option>';
                }
            } catch (error) {
                console.error('Hesap yükleme hatası:', error);
            }
        }

        async function loadMessages() {
            try {
                const response = await fetch('/api/messages');
                const messages = await response.json();
                
                const list = document.getElementById('messageList');
                document.getElementById('messageCount').textContent = '(' + messages.length + ' mesaj)';
                
                if (messages.length === 0) {
                    list.innerHTML = '<div style="color:#666;text-align:center;padding:20px;">Henüz mesaj yok</div>';
                } else {
                    list.innerHTML = messages.slice().reverse().map((msg) => 
                        '<div class="message-item">' +
                            '<div><strong>' + msg.phone + '</strong> → ' + msg.chatId + '</div>' +
                            '<div style="margin:5px 0;">' + msg.content + '</div>' +
                            '<div class="meta">' +
                                'Durum: <span class="badge badge-' + msg.status + '">' + msg.status + '</span>' +
                                ' | Gecikme: ' + msg.delay + 's' +
                                ' | ' + new Date(msg.createdAt).toLocaleString() +
                                (msg.sentAt ? ' | Gönderim: ' + new Date(msg.sentAt).toLocaleString() : '') +
                                (msg.error ? ' | Hata: ' + msg.error : '') +
                            '</div>' +
                        '</div>'
                    ).join('');
                }
            } catch (error) {
                console.error('Mesaj yükleme hatası:', error);
            }
        }

        async function removeAccount(phone) {
            if (!confirm(phone + ' hesabını silmek istediğinize emin misiniz?')) return;
            
            try {
                await fetch('/api/remove_account', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone })
                });
                addStatus('🗑️ Hesap silindi: ' + phone);
                loadAccounts();
                loadMessages();
            } catch (error) {
                addStatus('❌ Silme hatası: ' + error.message);
            }
        }

        function startAll() {
            fetch('/api/start_all', { method: 'POST' })
                .then(() => addStatus('▶️ Tüm hesaplar başlatıldı'))
                .catch(err => addStatus('❌ Hata: ' + err.message));
        }

        function stopAll() {
            fetch('/api/stop_all', { method: 'POST' })
                .then(() => addStatus('⏹️ Tüm hesaplar durduruldu'))
                .catch(err => addStatus('❌ Hata: ' + err.message));
        }

        function updateSettings() {
            const ping = document.getElementById('pingInterval').value;
            const delay = document.getElementById('globalDelay').value;
            
            fetch('/api/update_settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pingInterval: ping, messageDelay: delay })
            })
            .then(() => addStatus('⚙️ Ayarlar güncellendi'))
            .catch(err => addStatus('❌ Hata: ' + err.message));
        }

        // Otomatik yükleme
        setInterval(() => {
            loadAccounts();
            loadMessages();
        }, 5000);

        // İlk yükleme
        loadAccounts();
        loadMessages();
        addStatus('🚀 UserBot başlatıldı');
        addStatus('📡 ' + window.location.href);
    </script>
</body>
</html>
  `);
});

// API Rotaları
app.post('/api/add_account', async (req, res) => {
  const { phone } = req.body;
  if (!phone) {
    return res.status(400).json({ error: 'Telefon numarası gerekli' });
  }

  try {
    const client = await createClient(phone);
    const sessionKey = phone.replace(/[^0-9]/g, '');
    activeClients[sessionKey] = client;
    res.json({ success: true, account: accounts[sessionKey] });
  } catch (error) {
    console.error('Hesap ekleme hatası:', error);
    res.status(500).json({ error: error.message || 'Hesap eklenirken hata oluştu' });
  }
});

app.post('/api/add_message', (req, res) => {
  const { phone, chatId, content, delay = 5 } = req.body;
  
  if (!phone) return res.status(400).json({ error: 'Telefon numarası gerekli' });
  if (!chatId) return res.status(400).json({ error: 'Chat ID gerekli' });
  if (!content) return res.status(400).json({ error: 'Mesaj içeriği gerekli' });

  const message = {
    id: Date.now(),
    phone,
    chatId,
    content,
    delay: parseInt(delay),
    status: 'pending',
    createdAt: new Date().toISOString()
  };

  messages.push(message);
  saveData();
  res.json({ success: true, message });
});

app.post('/api/remove_account', (req, res) => {
  const { phone } = req.body;
  const sessionKey = phone.replace(/[^0-9]/g, '');
  
  delete sessions[sessionKey];
  delete accounts[sessionKey];
  delete activeClients[sessionKey];
  messages = messages.filter(m => m.phone !== phone);
  saveData();
  res.json({ success: true });
});

app.post('/api/start_all', (req, res) => {
  if (messageInterval) {
    clearInterval(messageInterval);
  }
  
  messageInterval = setInterval(() => {
    processMessages();
  }, 30000); // Her 30 saniyede bir kontrol et
  
  res.json({ success: true });
});

app.post('/api/stop_all', (req, res) => {
  if (messageInterval) {
    clearInterval(messageInterval);
    messageInterval = null;
  }
  res.json({ success: true });
});

app.post('/api/update_settings', (req, res) => {
  const { pingInterval, messageDelay } = req.body;
  if (pingInterval) {
    global.pingInterval = parseInt(pingInterval);
  }
  if (messageDelay) {
    global.messageDelay = parseInt(messageDelay);
  }
  res.json({ success: true });
});

app.get('/api/messages', (req, res) => {
  res.json(messages);
});

app.get('/api/accounts', (req, res) => {
  res.json(Object.values(accounts));
});

// Socket kod ve 2FA işlemleri
io.on('connection', (socket) => {
  console.log('Yeni bağlantı:', socket.id);

  socket.on('code_submit', (code) => {
    console.log('Kod alındı:', code);
    Object.keys(pendingCodes).forEach(key => {
      if (pendingCodes[key]) {
        pendingCodes[key](code);
        delete pendingCodes[key];
      }
    });
  });

  socket.on('2fa_submit', (password) => {
    console.log('2FA şifresi alındı');
    Object.keys(pending2FA).forEach(key => {
      if (pending2FA[key]) {
        pending2FA[key](password);
        delete pending2FA[key];
      }
    });
  });
});

// Sunucuyu başlat
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log('🚀 UserBot sunucu çalışıyor');
  console.log('📡 Port:', PORT);
  console.log('🔗 URL:', process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + PORT);
});

// Hataları yakala
process.on('uncaughtException', (error) => {
  console.error('Beklenmeyen hata:', error);
});

process.on('unhandledRejection', (error) => {
  console.error('Yakalanmayan promise hatası:', error);
});