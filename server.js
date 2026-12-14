const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static(__dirname));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const players = {};
let nextId = 1;

wss.on('connection', ws => {
    const id = nextId++;

    ws.on('message', raw => {
        const data = JSON.parse(raw);
        if (data.type === 'spawn') {
            players[id] = { x: data.x, y: data.y};
            ws.send(JSON.stringify({ type: 'init', id, players }))
        }

        broadcast({ ...data, id }, ws);
    });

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