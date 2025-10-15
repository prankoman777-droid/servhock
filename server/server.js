// Air Hockey Online Server
const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const cors = require('cors');
const path = require('path');

const app = express();
const server = http.createServer(app);

// Configure CORS
const ALLOWED_ORIGINS = [
    'http://localhost:8000',
    'https://famous-gnome-f6b701.netlify.app',
    'https://hock.pages.dev',
    // Preview deployments on Cloudflare Pages (replace with your actual preview subdomain if stable)
    'https://a57b3a32.hock.pages.dev',
    // static.run (Russia-friendly static hosting)
    'https://phoenix-1760494169811.staticrun.app',
    'https://cayon-1760498333782.staticrun.app'
];
app.use(cors({
    origin: (origin, cb) => {
        if (!origin) return cb(null, true);
        if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
        return cb(null, false);
    }
}));
app.use(express.json());

// Serve static files (for local testing)
app.use(express.static(path.join(__dirname, '..')));

// Socket.IO setup
const io = socketIO(server, {
    cors: {
        origin: (origin, cb) => {
            if (!origin) return cb(null, true);
            if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
            return cb(null, false);
        },
        methods: ['GET', 'POST'],
        credentials: false
    },
    pingTimeout: 60000,
    pingInterval: 25000
});

// Game state management
const games = new Map(); // roomId -> gameState
const waitingPlayers = []; // Players looking for match
const playerRooms = new Map(); // socketId -> roomId

// Generate unique room ID
function generateRoomId() {
    return 'room_' + Math.random().toString(36).substr(2, 9);
}

// Create new game room
function createGameRoom(player1, player2) {
    const roomId = generateRoomId();
    
    const gameState = {
        roomId: roomId,
        players: {
            player1: {
                id: player1.id,
                username: player1.username,
                score: 0,
                ready: false
            },
            player2: {
                id: player2.id,
                username: player2.username,
                score: 0,
                ready: false
            }
        },
        puck: {
            x: 0,
            y: 0,
            vx: 0,
            vy: 0
        },
        paddles: {
            player1: { x: 0, y: 0 },
            player2: { x: 0, y: 0 }
        },
        state: 'waiting', // waiting, playing, finished
        maxScore: 7,
        createdAt: Date.now()
    };
    
    games.set(roomId, gameState);
    playerRooms.set(player1.id, roomId);
    playerRooms.set(player2.id, roomId);
    
    // Join both players to room
    player1.socket.join(roomId);
    player2.socket.join(roomId);
    
    return { roomId, gameState };
}

// Socket.IO connection handler
io.on('connection', (socket) => {
    console.log(`✅ Player connected: ${socket.id}`);
    
    // Player wants to find a match
    // Helper: find first opponent not equal to this socket
    function takeOpponent(exceptId) {
        for (let i = 0; i < waitingPlayers.length; i++) {
            if (waitingPlayers[i].id !== exceptId) {
                return waitingPlayers.splice(i, 1)[0];
            }
        }
        return null;
    }

    socket.on('find-match', (playerData = {}) => {
        console.log(`🔍 Player ${socket.id} looking for match...`);
        
        const player = {
            id: socket.id,
            username: String(playerData.username || `Player_${socket.id.substr(0, 4)}`),
            socket: socket
        };

        // Remove duplicates of the same socket from queue (if any due to retries)
        for (let i = waitingPlayers.length - 1; i >= 0; i--) {
            if (waitingPlayers[i].id === socket.id) waitingPlayers.splice(i, 1);
        }

        // Try get opponent different from current
        const opponent = takeOpponent(socket.id);
        if (opponent) {
            
            // Create game room
            const { roomId, gameState } = createGameRoom(opponent, player);
            
            console.log(`🎮 Match created: ${roomId}`);
            console.log(`   Player 1: ${gameState.players.player1.username}`);
            console.log(`   Player 2: ${gameState.players.player2.username}`);
            
            // Notify both players
            opponent.socket.emit('match-found', {
                roomId: roomId,
                role: 'player1',
                opponent: gameState.players.player2.username,
                gameState: gameState
            });
            
            socket.emit('match-found', {
                roomId: roomId,
                role: 'player2',
                opponent: gameState.players.player1.username,
                gameState: gameState
            });

            // Start game immediately (no extra ready handshake)
            gameState.state = 'playing';
            io.to(roomId).emit('game-start');
            console.log(`🏁 Game auto-started in room ${roomId}`);
            // Re-emit as safety after 2s in case a client missed the event
            setTimeout(() => {
                if (games.get(roomId)?.state === 'playing') {
                    io.to(roomId).emit('reemit-game-start');
                }
            }, 2000);
            // Дополнительно через 6с повторим старт, если матч не перешёл в finished
            setTimeout(() => {
                const g = games.get(roomId);
                if (g && g.state === 'playing') {
                    io.to(roomId).emit('reemit-game-start');
                }
            }, 6000);
        } else {
            // Add to waiting list
            waitingPlayers.push(player);
            socket.emit('waiting-for-opponent');
            console.log(`⏳ Player ${socket.id} added to waiting list`);
        }
    });
    
    // Player is ready to start
    socket.on('player-ready', () => {
        const roomId = playerRooms.get(socket.id);
        if (!roomId) return;
        
        const gameState = games.get(roomId);
        if (!gameState) return;
        
        // Mark player as ready
        if (gameState.players.player1.id === socket.id) {
            gameState.players.player1.ready = true;
        } else if (gameState.players.player2.id === socket.id) {
            gameState.players.player2.ready = true;
        }
        
        // Check if both players are ready
        if (gameState.players.player1.ready && gameState.players.player2.ready) {
            gameState.state = 'playing';
            io.to(roomId).emit('game-start');
            console.log(`🏁 Game started in room ${roomId}`);
        }
    });
    
    // Paddle position update
    socket.on('paddle-update', (data) => {
        const roomId = playerRooms.get(socket.id);
        if (!roomId) return;
        
        const gameState = games.get(roomId);
        if (!gameState || gameState.state !== 'playing') return;
        
        // Update paddle position
        const playerRole = gameState.players.player1.id === socket.id ? 'player1' : 'player2';
        gameState.paddles[playerRole] = { x: data.x, y: data.y };
        
        // Broadcast to opponent only
        socket.to(roomId).emit('opponent-paddle-update', {
            x: data.x,
            y: data.y,
            role: playerRole
        });
    });
    
    // Puck position update (only from authoritative player)
    socket.on('puck-update', (data) => {
        const roomId = playerRooms.get(socket.id);
        if (!roomId) return;
        
        const gameState = games.get(roomId);
        if (!gameState || gameState.state !== 'playing') return;
        
        // Update puck state
        gameState.puck = {
            x: data.x,
            y: data.y,
            vx: data.vx,
            vy: data.vy
        };
        
        // Broadcast to room
        socket.to(roomId).emit('puck-sync', gameState.puck);
    });
    
    // Goal scored
    socket.on('goal-scored', (data) => {
        const roomId = playerRooms.get(socket.id);
        if (!roomId) return;
        
        const gameState = games.get(roomId);
        if (!gameState || gameState.state !== 'playing') return;
        
        // Update score
        if (data.scorer === 'player1') {
            gameState.players.player1.score++;
        } else {
            gameState.players.player2.score++;
        }
        
        console.log(`⚽ Goal! Room ${roomId} - Score: ${gameState.players.player1.score}:${gameState.players.player2.score}`);
        
        // Broadcast goal event
        io.to(roomId).emit('goal-event', {
            scorer: data.scorer,
            score: {
                player1: gameState.players.player1.score,
                player2: gameState.players.player2.score
            }
        });
        
        // Check for game over
        if (gameState.players.player1.score >= gameState.maxScore || 
            gameState.players.player2.score >= gameState.maxScore) {
            
            gameState.state = 'finished';
            const winner = gameState.players.player1.score >= gameState.maxScore ? 'player1' : 'player2';
            
            io.to(roomId).emit('game-over', {
                winner: winner,
                finalScore: {
                    player1: gameState.players.player1.score,
                    player2: gameState.players.player2.score
                }
            });
            
            console.log(`🏆 Game finished in room ${roomId}. Winner: ${winner}`);
        }
    });
    
    // Player disconnect
    socket.on('disconnect', () => {
        console.log(`❌ Player disconnected: ${socket.id}`);
        
        // Remove from waiting list
        for (let i = waitingPlayers.length - 1; i >= 0; i--) {
            if (waitingPlayers[i].id === socket.id) waitingPlayers.splice(i, 1);
        }
        console.log(`   Removed from waiting list (all duplicates)`);
        
        // Handle game room disconnect
        const roomId = playerRooms.get(socket.id);
        if (roomId) {
            const gameState = games.get(roomId);
            if (gameState) {
                // Notify opponent
                socket.to(roomId).emit('opponent-disconnected');
                console.log(`   Opponent disconnected from room ${roomId}`);
                
                // Clean up room
                games.delete(roomId);
                playerRooms.delete(gameState.players.player1.id);
                playerRooms.delete(gameState.players.player2.id);
            }
        }
    });
    
    // Cancel matchmaking
    socket.on('cancel-search', () => {
        const waitingIndex = waitingPlayers.findIndex(p => p.id === socket.id);
        if (waitingIndex !== -1) {
            waitingPlayers.splice(waitingIndex, 1);
            console.log(`🚫 Player ${socket.id} cancelled search`);
        }
    });
});

// Server info endpoint
app.get('/api/status', (req, res) => {
    const now = Date.now();
    const statusData = {
        status: 'online',
        timestamp: new Date(now).toISOString(),
        activeGames: games.size,
        waitingPlayers: waitingPlayers.length,
        connectedPlayers: io.sockets.sockets.size,
        env: process.env.NODE_ENV || 'development',
        port: process.env.PORT || 3000,
    };

    const wantsHtml = (req.query.view === 'html') ||
        (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/html'));

    if (!wantsHtml) {
        return res.json(statusData);
    }

    // Build games overview for HTML view
    const gameRows = Array.from(games.values()).map(g => {
        const p1 = g.players.player1;
        const p2 = g.players.player2;
        const score = `${p1.score}:${p2.score}`;
        const ageSec = Math.max(0, Math.round((now - g.createdAt) / 1000));
        return `
            <tr>
                <td><code>${g.roomId}</code></td>
                <td>${g.state}</td>
                <td>${p1.username}</td>
                <td>${p2.username}</td>
                <td>${score}</td>
                <td>${ageSec}s</td>
            </tr>
        `;
    }).join('');

    const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Neon Hockey · Server Status</title>
  <style>
    :root {
      --bg1: #09091a;
      --bg2: #000000;
      --cyan: #00ffff;
      --pink: #ff0066;
      --violet: #8800ff;
      --green: #00ff88;
    }
    html, body { margin:0; padding:0; background: radial-gradient(1200px 800px at 20% 10%, var(--bg1), var(--bg2)); color:#e6f7ff; font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; }
    .wrap { max-width: 1100px; margin: 32px auto; padding: 0 16px; }
    .header { display:flex; align-items:center; justify-content:space-between; gap:16px; }
    .title { font-size: 28px; letter-spacing: .1em; text-transform: uppercase; color:#fff; text-shadow: 0 0 6px var(--pink), 0 0 16px var(--pink), 0 0 32px var(--pink); }
    .meta { color:#9fd; opacity:.9; font-size:14px; }
    .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(220px,1fr)); gap:16px; margin-top:20px; }
    .card { background: rgba(10,10,25, .6); border:1px solid rgba(136,0,255,.35); border-radius: 14px; padding:16px; box-shadow: 0 0 10px rgba(136,0,255,.25), 0 0 24px rgba(0,255,255,.08); }
    .card h3 { margin:0 0 8px 0; font-size:14px; letter-spacing:.15em; color:#aef; text-transform: uppercase; }
    .value { font-size: 28px; font-weight: 800; color:#fff; text-shadow: 0 0 8px var(--cyan), 0 0 18px var(--cyan); }
    .row { display:flex; gap:12px; align-items:center; }
    .pill { display:inline-block; padding:4px 10px; border-radius:999px; border:1px solid rgba(0,255,255,.35); color:#cff; background: rgba(0,255,255,.08); text-shadow: 0 0 8px rgba(0,255,255,.35); font-size:12px; }
    .links { margin-top: 8px; font-size: 14px; }
    .links a { color:#9ff; text-decoration: none; border-bottom: 1px dashed rgba(0,255,255,.4); }
    table { width:100%; border-collapse: collapse; margin-top: 12px; font-size: 14px; }
    th, td { padding:10px 12px; border-bottom: 1px solid rgba(255,255,255,.08); }
    th { text-align:left; color:#cff; letter-spacing:.1em; font-size:12px; text-transform: uppercase; }
    tr:hover td { background: rgba(0,255,255,.04); }
    code { color:#fff; text-shadow: 0 0 6px rgba(255,255,255,.25); }
    footer { margin: 24px 0 8px; opacity:.7; font-size: 12px; color:#cfe; }
    .ok { color: var(--green); text-shadow: 0 0 8px rgba(0,255,136,.5); }
    .dot { width:8px; height:8px; border-radius:50%; background: var(--green); box-shadow: 0 0 8px var(--green), 0 0 16px var(--green); display:inline-block; margin-right:8px; }
    .refresh { color:#9bf; font-size: 12px; margin-left: 8px; opacity:.8; }
  </style>
  <script>
    setTimeout(() => { location.reload(); }, 5000); // auto-refresh every 5s
  </script>
  </head>
  <body>
    <div class="wrap">
      <div class="header">
        <div class="row">
          <span class="dot"></span>
          <div class="title">Neon Hockey · Server Status</div>
        </div>
        <div class="meta">ENV: <span class="pill">${statusData.env}</span> · PORT: <span class="pill">${statusData.port}</span> · ${statusData.timestamp} <span class="refresh">(auto-refresh 5s)</span></div>
      </div>

      <div class="grid">
        <div class="card"><h3>Состояние</h3><div class="value ok">ONLINE</div></div>
        <div class="card"><h3>Активных игр</h3><div class="value">${statusData.activeGames}</div></div>
        <div class="card"><h3>В очереди</h3><div class="value">${statusData.waitingPlayers}</div></div>
        <div class="card"><h3>Подключено игроков</h3><div class="value">${statusData.connectedPlayers}</div></div>
      </div>

      <div class="card" style="margin-top:20px;">
        <h3>Игровые комнаты</h3>
        ${games.size === 0 ? '<div class="meta">Нет активных комнат</div>' : ''}
        ${games.size > 0 ? `
        <table>
          <thead>
            <tr>
              <th>Комната</th>
              <th>Статус</th>
              <th>Игрок 1</th>
              <th>Игрок 2</th>
              <th>Счёт</th>
              <th>Возраст</th>
            </tr>
          </thead>
          <tbody>
            ${gameRows}
          </tbody>
        </table>
        ` : ''}
        <div class="links" style="margin-top:12px;">JSON: <a href="/api/status">/api/status</a> · HTML: <a href="/api/status?view=html">/api/status?view=html</a></div>
      </div>

      <footer>Neon Hockey Monitoring · Socket.IO server health</footer>
    </div>
  </body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
});

// Redirect root to the public frontend (backend root is not a site)
app.get('/', (req, res) => {
    res.redirect(302, 'https://cayon-1760498333782.staticrun.app');
});

// Start server
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`
╔═══════════════════════════════════════════════════╗
║   🏒 Air Hockey Online Server                     ║
║                                                   ║
║   Server running on port ${PORT}                    ║
║   Ready for connections!                         ║
╚═══════════════════════════════════════════════════╝
    `);
});

// Cleanup old games (every 5 minutes)
setInterval(() => {
    const now = Date.now();
    const GAME_TIMEOUT = 30 * 60 * 1000; // 30 minutes
    
    for (const [roomId, gameState] of games.entries()) {
        if (now - gameState.createdAt > GAME_TIMEOUT) {
            console.log(`🧹 Cleaning up old game: ${roomId}`);
            games.delete(roomId);
            playerRooms.delete(gameState.players.player1.id);
            playerRooms.delete(gameState.players.player2.id);
        }
    }
}, 5 * 60 * 1000);


