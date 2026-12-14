// Claude: Serves the game, handles Discord login, saves bananas in MongoDB and relays multiplayer messages.
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { MongoClient } = require('mongodb');

// Claude: Secrets come from environment variables (Render's Environment tab), never from the code.
const { DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_REDIRECT_URI, MONGODB_URI } = process.env;

// Claude: users holds { _id: Discord id, name, bananas }. sessions holds { _id: login token, userId, createdAt }.
const mongo = new MongoClient(MONGODB_URI);
const db = mongo.db('fishing');
const usersDb = db.collection('users');
const sessionsDb = db.collection('sessions');

// Claude: How long a login lasts: 30 days, in seconds.
const SESSION_SECONDS = 60 * 60 * 24 * 30;

const app = express();
app.use(express.static(__dirname));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Claude: Fish rarities. Moved here from index.html so players can't change their own odds or rewards.
const rarities = [
    { name: 'Common', weight: 60, bananas: 0 },
    { name: 'Uncommon', weight: 25, bananas: 1 },
    { name: 'Rare', weight: 10, bananas: 1 },
    { name: 'Very rare', weight: 4, bananas: 2 },
    { name: 'Legendary', weight: 1, bananas: 5 }
];

// Claude: Same weighted pick as before, but it returns the whole rarity so the banana value comes with it.
function pickWeighted(items) {
    const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
    let random = Math.random() * totalWeight;
    for (const item of items) {
        if (random < item.weight) return item;
        random -= item.weight;
    }
}

// Claude: Reads one cookie from a request. Cookies arrive as a single "a=1; b=2" string.
function getCookie(req, name) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
        const [key, ...rest] = part.trim().split('=');
        if (key === name) return decodeURIComponent(rest.join('='));
    }
    return null;
}

// Claude: Finds the logged-in user from their session cookie, or returns null for guests.
async function getUser(req) {
    const token = getCookie(req, 'session');
    if (!token) return null;
    const session = await sessionsDb.findOne({ _id: token });
    if (!session) return null;
    return usersDb.findOne({ _id: session.userId });
}

// Claude: Step 1 of login: sends the player to Discord.
// Claude: "state" is a random value checked when they come back, so other sites can't fake a login.
app.get('/login', (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', `oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`);
    const params = new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        redirect_uri: DISCORD_REDIRECT_URI,
        response_type: 'code',
        // Claude: "identify" only asks for their id and name, nothing else.
        scope: 'identify',
        state
    });
    res.redirect('https://discord.com/oauth2/authorize?' + params);
});

// Claude: Step 2 of login: Discord sends the player back here with a one-time code.
app.get('/auth/discord/callback', async (req, res) => {
    try {
        const { code, state } = req.query;
        if (!code || !state || state !== getCookie(req, 'oauth_state')) return res.redirect('/');

        // Claude: Trades the code for an access token. This needs the client secret, so it can only happen on the server.
        const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: DISCORD_CLIENT_ID,
                client_secret: DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: DISCORD_REDIRECT_URI
            })
        });
        if (!tokenRes.ok) return res.redirect('/');
        const tokenData = await tokenRes.json();

        // Claude: Uses the token to ask Discord who this is.
        const userRes = await fetch('https://discord.com/api/users/@me', {
            headers: { Authorization: 'Bearer ' + tokenData.access_token }
        });
        if (!userRes.ok) return res.redirect('/');
        const discordUser = await userRes.json();

        // Claude: global_name is their display name. Older accounts may only have username.
        const name = discordUser.global_name || discordUser.username;

        // Claude: Creates the user with 0 bananas the first time, and updates their name every time.
        await usersDb.updateOne(
            { _id: discordUser.id },
            { $set: { name }, $setOnInsert: { bananas: 0 } },
            { upsert: true }
        );

        // Claude: Makes a random login token, saves it and gives it to the browser as a cookie.
        const token = crypto.randomBytes(32).toString('hex');
        await sessionsDb.insertOne({ _id: token, userId: discordUser.id, createdAt: new Date() });
        res.setHeader('Set-Cookie', [
            `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}`,
            'oauth_state=; Path=/; Max-Age=0'
        ]);
        res.redirect('/');
    } catch (err) {
        console.error('Login failed:', err);
        res.redirect('/');
    }
});

// Claude: Logs out by deleting the session. Link to /logout from the page if you want a logout button.
app.get('/logout', async (req, res) => {
    const token = getCookie(req, 'session');
    if (token) await sessionsDb.deleteOne({ _id: token });
    res.setHeader('Set-Cookie', 'session=; Path=/; Max-Age=0');
    res.redirect('/');
});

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
    const choices = free.length > 0 ? free : [...Array(SPOT_COUNT).keys()];
    return choices[Math.floor(Math.random() * choices.length)];
}

wss.on('connection', (ws, req) => {
    const id = nextId++;
    // Claude: Starts looking up who this is right away. Messages wait for it before doing anything.
    const userReady = getUser(req).catch(() => null);
    // Claude: Guests' bananas live only here and are lost when they disconnect.
    let bananas = 0;
    // Claude: True between a cast and a catch, so each cast can only catch one fish.
    let casting = false;

    ws.on('message', async raw => {
        let data;
        try { data = JSON.parse(raw); } catch { return; }
        const user = await userReady;

        if (data.type === 'join') {
            if (players[id]) return;
            if (user) bananas = user.bananas;
            const spot = pickSpot();
            // Claude: The name shown above this player's head: their Discord name, or "Guest" plus their id.
            const label = user ? user.name : 'Guest ' + id;
            ws.send(JSON.stringify({
                type: 'init', id, spot, players,
                name: user ? user.name : null,
                label,
                bananas
            }));
            // Claude: The label is stored with the spot, so players who join later get everyone's names in their init message.
            players[id] = { spot, label };
            broadcast({ type: 'spawn', id, spot, label }, ws);
            return;
        }

        if (!players[id]) return;

        if (data.type === 'cast') casting = true;
        if (data.type === 'reel') casting = false;

        if (data.type === 'catch') {
            if (!casting) return;
            casting = false;
            const fish = pickWeighted(rarities);
            if (user) {
                // Claude: $inc adds to the saved total, so two open tabs can't overwrite each other's bananas.
                const updated = await usersDb.findOneAndUpdate(
                    { _id: user._id },
                    { $inc: { bananas: fish.bananas } },
                    { returnDocument: 'after' }
                );
                bananas = updated.bananas;
            } else {
                bananas += fish.bananas;
            }
            ws.send(JSON.stringify({ type: 'caught', fish: fish.name, earned: fish.bananas, bananas }));
            // Claude: Catches aren't relayed to other players.
            return;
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
// Claude: Connects to MongoDB before starting. The index makes MongoDB delete sessions automatically after 30 days.
mongo.connect().then(async () => {
    await sessionsDb.createIndex({ createdAt: 1 }, { expireAfterSeconds: SESSION_SECONDS });
    server.listen(PORT, () => console.log('Listening on port ' + PORT));
});
