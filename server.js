// Claude: Serves your game files and relays messages between connected players.
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static(__dirname));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Claude: How many spawn spots there are. Keep this the same as the number of entries in shorePoints in index.html.
const SPOT_COUNT = 6;

// Claude: Everyone currently online, by id: { spot } is the index of the shore point they're standing on.
const players = {};
let nextId = 1;

// Claude: Picks a random spot nobody is standing on. If every spot is taken, any spot is allowed.
function pickSpot() {
    const taken = Object.values(players).map(p => p.spot);
    const free = [];
    for (let i = 0; i < SPOT_COUNT; i++) {
        if (!taken.includes(i)) free.push(i);
    }
    // Claude: [...Array(SPOT_COUNT).keys()] is the list 0, 1, 2 ... SPOT_COUNT - 1.
    const choices = free.length > 0 ? free : [...Array(SPOT_COUNT).keys()];
    return choices[Math.floor(Math.random() * choices.length)];
}

wss.on('connection', ws => {
    const id = nextId++;

    ws.on('message', raw => {
        const data = JSON.parse(raw);

        if (data.type === 'join') {
            const spot = pickSpot();
            // Claude: Sends the new player their id, their spot and everyone already online.
            // Claude: This is sent before they're added to players, so the list doesn't include themselves.
            ws.send(JSON.stringify({ type: 'init', id, spot, players }));
            players[id] = { spot };
            // Claude: Tells everyone else where the new player spawned.
            broadcast({ type: 'spawn', id, spot }, ws);
            return;
        }

        // Claude: Ignores cast and reel messages from someone who hasn't joined yet.
        if (!players[id]) return;
        broadcast({ ...data, id }, ws);
    });

    // Claude: When someone leaves, their spot becomes free again because they're removed from players.
    ws.on('close', () => {
        delete players[id];
        broadcast({ type: 'leave', id });
    });
});

function broadcast(data, except) {
    const text = JSON.stringify(data);
    for (const client of wss.clients) {
        if (client !== except && client.readyState === 1) client.send(text);
    }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Listening on port ' + PORT));