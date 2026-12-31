// Claude: Serves the game, handles Google login, saves bananas in MongoDB and relays multiplayer messages.
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { MongoClient } = require('mongodb');
const { OAuth2Client } = require('google-auth-library');

// Claude: Secrets come from environment variables (Render's Environment tab), never from the code.
// Claude: GOOGLE_CLIENT_ID comes from Google Cloud Console. ADMIN_KEY is a long random password you make up,
// Claude: used to create codes that move old Discord accounts to Google.
const { GOOGLE_CLIENT_ID, ADMIN_KEY, MONGODB_URI } = process.env;
// Claude: Checks Google's sign-in proof. It downloads Google's public keys now and then and reuses them.
const googleClient = new OAuth2Client();

// Claude: users holds { _id, name, bananas, googleSub }. googleSub is Google's id for the player. Players from before Google
// Claude: keep their Discord id as _id (so their progress stays); newer players have an _id starting with "g-".
// Claude: sessions holds { _id: login token, userId, createdAt }. linkCodes holds { _id: code, userId, createdAt }.
const mongo = new MongoClient(MONGODB_URI);
const db = mongo.db('fishing');
const usersDb = db.collection('users');
const sessionsDb = db.collection('sessions');
const linkCodesDb = db.collection('linkCodes');
// Claude: weekly holds one record per week: { _id: week's start date, biggest: {...}, rarest: {...} } for the leaderboard.
const weeklyDb = db.collection('weekly');

// Claude: How long a login lasts: about 6 months (182 days), in seconds.
const SESSION_SECONDS = 60 * 60 * 24 * 182;
// Claude: How long a code for moving an old account to Google works: 7 days, in seconds.
const LINK_CODE_SECONDS = 60 * 60 * 24 * 7;

const app = express();
const server = http.createServer(app);
// Claude: maxPayload rejects messages bigger than 1 KB. Real game messages are under 100 bytes.
const wss = new WebSocketServer({ server, maxPayload: 1024 });

// Claude: Fish rarities and the fish in each one. Kept on the server so players can't change their own odds or rewards.
// Claude: A catch picks a rarity first (by weight), then one fish from that rarity at random.
// Claude: To change the odds, edit a weight. Weights don't need to add up to 100; each one is its share of the total.
// Claude: Each fish has its own banana value, so two fish of the same rarity can be worth different amounts.
// Claude: To add a fish, put its picture in the "fish" folder and add one line to the right rarity: { id: '...', name: '...', bananas: 3, size: [10, 20], image: 'fish/....png' }.
// Claude: size is the fish's normal size range in inches (smallest, biggest).
// Claude: The id is how catches are saved in the database, so give each fish its own and never change it once people have caught it
// Claude: (renaming the fish is fine). Use only letters, numbers and _ in ids: no dots or $.
// Claude: The Critterpedia lists fish in the same order as here.
// Claude: luckPower is how strongly a bobber's luck boosts that rarity: its weight is multiplied by luck to that power.
// Claude: So with a 2x luck bobber, Uncommon is x2, Rare x4, Epic x8 and Legendary x16 (before the odds are re-totaled).
const rarities = [
    { name: 'Common', weight: 64, luckPower: 0, fish: [
        { id: 'smbass', name: 'Smallmouth Bass', bananas: 3, size: [8, 20], image: 'fish/1_smbass.png' },
        { id: 'btrout', name: 'Brown Trout', bananas: 4, size: [10, 26], image: 'fish/1_btrout.png' }
    ] },
    { name: 'Uncommon', weight: 25, luckPower: 1, fish: [
        { id: 'carp', name: 'Carp', bananas: 5, size: [12, 30], image: 'fish/2_carp.png' },
        { id: 'rtrout', name: 'Rainbow Trout', bananas: 8, size: [10, 24], image: 'fish/2_rtrout.png' }
    ] },
    { name: 'Rare', weight: 10, luckPower: 2, fish: [
        { id: 'eel', name: 'Eel', bananas: 15, size: [16, 40], image: 'fish/3_eel.png' },
        { id: 'koi', name: 'Koi', bananas: 16, size: [10, 28], image: 'fish/3_koi.png'}
    ] },
    { name: 'Epic', weight: 0.95, luckPower: 3, fish: [
        { id: 'catfish', name: 'Catfish', bananas: 70, size: [15, 45], image: 'fish/4_catfish.png' }
    ] },
    { name: 'Legendary', weight: 0.05, luckPower: 4, fish: [
        { id: 'sturgeon', name: 'Sturgeon', bananas: 600, size: [40, 90], image: 'fish/5_sturgeon.png' }
    ] },
    // Claude: Mythic uses luckPower 2 (like Rare), so better bobbers help, but Diamond and Galaxy don't run away with it.
    // Claude: With these numbers it adds only about 2.5% to income at every bobber, and Legendary stays exactly as rare.
    // Claude: fact is optional: a short line shown on the fish's Critterpedia card once it's caught.
    { name: 'Mythic', weight: 0.01, luckPower: 2, fish: [
        { id: 'axolotl', name: 'Axolotl', bananas: 1500, size: [8, 12], image: 'fish/6_axolotl.png',
          fact: 'Critically endangered: wild axolotls live only in the lakes and canals of Mexico City.' }
    ] }
];

// Claude: Picks one item, where items with a bigger weight come up more often.
function pickWeighted(items) {
    const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
    let random = Math.random() * totalWeight;
    for (const item of items) {
        if (random < item.weight) return item;
        random -= item.weight;
    }
    return items[items.length - 1];
}

// Claude: Rarity first, then any fish in it with equal chances. Rarities with no fish listed are skipped.
// Claude: luck comes from the equipped bobber (1 = no boost), times any bait's luck.
// Claude: boost multiplies single rarities, by name (from bait), for example { Rare: 3 }.
function pickFish(luck = 1, boost = {}) {
    const choices = rarities
        .filter(r => r.fish.length > 0)
        .map(r => ({ rarity: r, weight: r.weight * Math.pow(luck, r.luckPower || 0) * (boost[r.name] || 1) }));
    const rarity = pickWeighted(choices).rarity;
    const fish = rarity.fish[Math.floor(Math.random() * rarity.fish.length)];
    return { id: fish.id, rarity: rarity.name, bananas: fish.bananas, name: fish.name, image: fish.image, sizeRange: fish.size || [10, 20] };
}

// Claude: ── Fish sizes ──
// Claude: Every catch gets a size within its fish's range, usually near the middle.
// Claude: After the fish is picked, there's a HUGE_CHANCE it's huge: bigger than its normal biggest, and worth more bananas.
const HUGE_CHANCE = 0.04;
const HUGE_BANANAS = 2.5;            // Claude: A huge fish is worth this many times its normal bananas (rounded).
const HUGE_SIZE = [1.15, 1.4];       // Claude: A huge fish is this many times bigger than the normal biggest.

// Claude: Rolls a size (in inches, one decimal) and whether the fish is huge.
// Claude: ratio is the size compared to an average one of that fish, so the game can draw big ones bigger.
function rollSize(range) {
    const [min, max] = range;
    const huge = Math.random() < HUGE_CHANCE;
    const size = huge
        ? max * (HUGE_SIZE[0] + Math.random() * (HUGE_SIZE[1] - HUGE_SIZE[0]))
        : min + (max - min) * (Math.random() + Math.random()) / 2;
    return { size: Math.round(size * 10) / 10, huge, ratio: size / ((min + max) / 2) };
}

// Claude: How much smaller the minigame's green zone is for rarer fish (1 = normal size). Kept small on purpose.
const ZONE_BY_RARITY = { Rare: 0.95, Epic: 0.9, Legendary: 0.85, Mythic: 0.8 };

// Claude: Every fish, grouped by rarity. Sent to players so the Critterpedia can show uncaught fish as silhouettes.
const critterpedia = rarities.map(r => ({
    rarity: r.name,
    fish: r.fish.map(f => ({ id: f.id, name: f.name, bananas: f.bananas, image: f.image, fact: f.fact }))
}));


// Claude: ── Shop ──────────────────────────────────────────────────────────────────────
// Claude: Everything about prices and effects lives here on the server. The page only shows these numbers;
// Claude: every purchase is checked and paid for here, so editing the page can't give anyone free items.

// Claude: Bobbers are shared by every rod. luck boosts rarer fish (see luckPower above). The first one is free and everyone owns it.
// Claude: To add a bobber, add a line with a new id. Never change an id once people have bought it.
const BOBBERS = [
    { id: 'red',     name: 'Red Bobber',     price: 0,      luck: 1,    image: 'items/bobbers/bobber1.png' },
    { id: 'green',   name: 'Green Bobber',   price: 600,    luck: 1.15, image: 'items/bobbers/bobber2.png' },
    { id: 'yellow',  name: 'Yellow Bobber',  price: 2000,   luck: 1.3,  image: 'items/bobbers/bobber3.png' },
    { id: 'purple',  name: 'Purple Bobber',  price: 7800,   luck: 1.5,  image: 'items/bobbers/bobber4.png' },
    { id: 'golden',  name: 'Golden Bobber',  price: 28500,  luck: 1.75, image: 'items/bobbers/bobber5.png' },
    { id: 'diamond', name: 'Diamond Bobber', price: 78000,  luck: 2.05, image: 'items/bobbers/bobber6.png' },
    { id: 'galaxy',  name: 'Galaxy Bobber',  price: 240000, luck: 2.4,  image: 'items/bobbers/bobber7.png' }
];

// Claude: Rods, each with its own upgrades. Upgrade levels are saved separately for each rod.
// Claude: values[level] is the effect at that level (level 0 = not upgraded); costs[level] is the price of the next level.
// Claude: wait: [shortest, longest] wait for a bite, in seconds. Each bite comes at a random time between the two.
// Claude: bar: width of the green zone in the minigame, in pixels (the bar is 300 wide).
// Claude: window: seconds you have to tap after the ! appears.
// Claude: labels[level] is how each level's effect is written in the shop.
// Claude: The Basic Rod is the beginner rod: its upgrades are cheap but small. Better rods can have bigger ones.
const RODS = [
    { id: 'basic', name: 'Basic Rod', image: 'items/rods/rod1.png', 
        // image for player
        held: { image: 'items/rods/rod1_p.png', width: 185, size: 85, handle: [27, 151], tip: [113, 9] },
        upgrades: {
        // Claude: 10 levels each. Early levels are cheap, later ones cost more; level 10 is the same as the old level 5.
        wait:   { name: 'Faster Bites', desc: 'Average wait for a bite',
                  values: [[5, 25], [4.9, 24.4], [4.8, 23.8], [4.7, 23.2], [4.6, 22.6], [4.5, 22], [4.4, 21.4], [4.3, 20.8], [4.2, 20.2], [4.1, 19.6], [4, 19]],
                  labels: ['15s', '14.65s', '14.3s', '13.95s', '13.6s', '13.25s', '12.9s', '12.55s', '12.2s', '11.85s', '11.5s'],
                  costs: [150, 200, 250, 350, 450, 550, 700, 850, 1000, 1100] },
        bar:    { name: 'Bigger Catch Zone', desc: 'Wider green zone in the minigame',
                  values: [60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80],
                  labels: ['60 wide', '62 wide', '64 wide', '66 wide', '68 wide', '70 wide', '72 wide', '74 wide', '76 wide', '78 wide', '80 wide'],
                  costs: [80, 120, 180, 250, 330, 420, 520, 600, 700, 850] },
        window: { name: 'Quick Reflexes', desc: 'More time to tap after the !',
                  values: [1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.1, 2.2],
                  labels: ['1.2s', '1.3s', '1.4s', '1.5s', '1.6s', '1.7s', '1.8s', '1.9s', '2.0s', '2.1s', '2.2s'],
                  costs: [25, 40, 60, 90, 120, 160, 200, 250, 300, 355] }
    } }
];

// Claude: ── Bait ──────────────────────────────────────────────────────────────────────
// Claude: Personal baits are bought in packs and used up one per fish caught. Only one is in use at a time.
// Claude: luck multiplies the bobber's luck; boost multiplies single rarities (3 = three times as likely, before re-totaling).
// Claude: uses is how many fish one purchase lasts. You can only buy a bait while you have fewer than uses left of it.
// Claude: Never change an id once people have bought it.
const BAITS = [
    { id: 'worms',  name: 'Worms',       desc: 'A little extra luck on every fish',             price: 40,  uses: 40, luck: 1.1 },
    { id: 'lure',   name: 'Shiny Lure',  desc: 'Rare fish bite three times as often',           price: 50,  uses: 30, boost: { Rare: 3, Common: 0.5 } },
    { id: 'golden', name: 'Golden Bait', desc: 'Epic 4x, Legendary 8x as often. It\'s a gamble!', price: 400, uses: 10, boost: { Epic: 4, Legendary: 8 } }
];

// Claude: Chum is for the whole server: anyone can buy it, and everyone online gets quicker bites until it runs out.
// Claude: It can't be bought again until it has run out.
// Claude: waitMultiplier shortens every wait for a bite (0.6 = 40% shorter).
const CHUM = { name: 'Chum', desc: 'Quicker bites for everyone on the beach', price: 200, minutes: 10, waitMultiplier: 0.6 };
// Claude: When the current chum runs out (a time in milliseconds; 0 or in the past = no chum). Resets if the server restarts.
let chumUntil = 0;
// Claude: True while someone's chum purchase is being saved, so two people can't buy it at the same moment.
let chumBuying = false;
const chumActive = () => Date.now() < chumUntil;
// Claude: Mythic Chum: only from the Christmas tree (one per player). It's for the whole server for a short time, one chum at a time.
// Claude: It doesn't make bites quicker; it boosts Mythic fish a lot and Legendary fish a little.
const MYTHIC_CHUM = { name: 'Mythic Chum', desc: 'Much better odds for Mythic fish, a little better for Legendary', minutes: 10, boost: { Mythic: 10, Legendary: 1.5 } };
// Claude: The rarity boosts of the Mythic Chum running now (null = a normal chum, or none).
let chumBoost = null;
// Claude: Multiplies two boost tables together, so a bait's boost and the chum's boost both count.
function mergeBoosts(a, b) {
    const out = { ...a };
    for (const [rarity, mult] of Object.entries(b)) out[rarity] = (out[rarity] || 1) * mult;
    return out;
}

// Claude: ── Hats ──────────────────────────────────────────────────────────────────────
// Claude: Hats are worn on the player's head, on the beach and in the inventory. To add one, put its picture in items/hats/
// Claude: and add a line like this (never change an id once people own it):
// Claude:   { id: 'straw', name: 'Straw Hat', desc: 'Keeps the sun off', image: 'items/hats/straw.png', price: 500,
// Claude:     worn: { width: 150, x: 55, y: -20 } },
// Claude: worn is where the hat sits, measured in player.png's own pixels (the picture is 260 wide and 360 tall):
// Claude: width is how wide the hat is drawn, and x, y is where its top-left corner goes (y can be negative, above the picture).
// Claude: price is only needed if it's for sale (see buy_hat). Leave price out for hats that are only given as rewards.
const HATS = [
    // Claude: Christmas Eve 2026 gift from the tree (not for sale).
    { id: 'santa', name: 'Santa Hat', desc: 'Merry Christmas!', image: 'items/hats/santa.png',
      worn: { width: 215, x: -9, y: -35 } },
    { id: '2027', name: 'NYE 2027 Hat', desc: 'Happy New Year 2027!', image: 'items/hats/2027.png',
      worn: { width: 170, x: 28, y: -100 } },
];

// fireworks!
const FIREWORK_DATES = ['12-30', '12-31', '01-01', '07-04'];
const FIREWORK_COLORS = ['#ff4d4d', '#ffd23f', '#4dff88', '#4dc3ff', '#c77dff', '#ff7ac8'];
const FIREWORK_EVERY_SECONDS = 4;

// midnight show
const FAST_SECONDS = 1;    
const FAST_MINUTES = 10;   

// pick random from a list
const pickOne = list => list[Math.floor(Math.random() * list.length)];


// checks if time - 12 hours is time on the list, so 1 am still counts as day before
function isFireworkNight() {
    const evening = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const parts = new Intl.DateTimeFormat('en-us', {timeZone: 'America/New_York', month: '2-digit', day: '2-digit'}).formatToParts(evening);
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    return FIREWORK_DATES.includes(month + '-' + day);
} // returns true or false if it is or isn't a firework night


function isMidnightShow() {
    return true;
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const get = type => parts.find(p => p.type === type).value;
    return get('month') === '01' && get('day') === '01' && get('hour') === '00' && Number(get('minute')) < FAST_MINUTES;
}

let secondsWaited = 0;
setInterval(() => {
    secondsWaited++;
    const every = isMidnightShow() ? FAST_SECONDS : FIREWORK_EVERY_SECONDS;
    if (secondsWaited < every) return;     // Claude: not time yet
    secondsWaited = 0;
    if (!isFireworkNight()) return;
    const delay = Math.random() * 1000;     // Claude: 0 to 1 second
    setTimeout(() => {
        broadcast({
            type: 'firework',
            kind: pickOne([1, 2]),
            color: pickOne(FIREWORK_COLORS),
            x: 200 + Math.random() * 480,
            y: -5 + Math.random() * 20
        });
    }, delay);
}, 1000);





// Claude: Sent to every player so the shop, bait and inventory windows can list items, prices and effects.
const shopCatalog = { bobbers: BOBBERS, rods: RODS, baits: BAITS, chum: CHUM, hats: HATS };

// Claude: ── New items ─────────────────────────────────────────────────────────────────
// Claude: newItems in the database lists items a player got but hasn't clicked yet, like 'bait:worms' or 'hat:straw'.
// Claude: The inventory shows a red ! on them. Bought items are never new (you know you bought them).
const ITEM_LISTS = { bait: BAITS, hat: HATS, rod: RODS, bobber: BOBBERS };
function isItemKey(key) {
    if (typeof key !== 'string') return false;
    const [kind, itemId] = key.split(':');
    return Object.hasOwn(ITEM_LISTS, kind) && ITEM_LISTS[kind].some(x => x.id === itemId);
}
// Claude: The "new" keys for free bait: only baits they had none of before (getting more of a bait you have isn't new).
function newBaitKeys(gear, baitIds) {
    return baitIds.filter(baitId => !(gear.baits[baitId] > 0)).map(baitId => 'bait:' + baitId);
}

// Claude: Reads a player's items from their database record, filling in the free starter items and ignoring anything unknown.
function gearFrom(record) {
    const owned = Array.isArray(record && record.bobbers) ? record.bobbers.filter(id => BOBBERS.some(b => b.id === id)) : [];
    if (!owned.includes(BOBBERS[0].id)) owned.unshift(BOBBERS[0].id);
    const bobber = record && owned.includes(record.bobber) ? record.bobber : BOBBERS[0].id;
    // Claude: Rods they own (everyone has the first one). Upgrade levels are saved separately, in rods.
    const rodsOwned = Array.isArray(record && record.rodsOwned) ? record.rodsOwned.filter(id => RODS.some(r => r.id === id)) : [];
    if (!rodsOwned.includes(RODS[0].id)) rodsOwned.unshift(RODS[0].id);
    const rod = record && rodsOwned.includes(record.rod) ? record.rod : RODS[0].id;
    const rods = record && record.rods && typeof record.rods === 'object' ? record.rods : {};
    // Claude: Hats they own, and the one they're wearing (null = no hat).
    const hats = Array.isArray(record && record.hats) ? record.hats.filter(id => HATS.some(h => h.id === id)) : [];
    const hat = record && hats.includes(record.hat) ? record.hat : null;
    // Claude: How many fish of each bait are left, and which bait is in use (only if some is left).
    const baits = {};
    for (const b of BAITS) baits[b.id] = Math.max(0, Number(record && record.baits && record.baits[b.id]) || 0);
    const bait = record && baits[record.bait] > 0 ? record.bait : null;
    const newItems = Array.isArray(record && record.newItems) ? record.newItems.filter(isItemKey) : [];
    // Claude: Mythic Chums they're holding (from the Christmas tree). Used one at a time.
    const mythicChums = Math.max(0, Number(record && record.mythicChums) || 0);
    return { bobbers: owned, bobber, rod, rods, rodsOwned, hats, hat, baits, bait, newItems, mythicChums };
}

// Claude: ── Daily quests ──────────────────────────────────────────────────────────────
// Claude: Everyone on the server gets the same quests each day. They change at QUEST_RESET_HOUR, New York time.
// Claude: Each day, DAILY_QUEST_COUNT different quest types are picked at random from QUEST_TYPES,
// Claude: each with a random amount between min and max (and a random fish of that rarity, if it has one).
// Claude: To add a quest type, add a line. In text, {n} becomes the amount and {fish} becomes the fish's name.
// Claude: Leave out rarity for quests where any fish counts.
const QUEST_RESET_HOUR = 5;
// Claude: Daily bonus: the first DAILY_BONUS.fish fish each quest day give DAILY_BONUS.bananas extra bananas each.
// Claude: It resets with the quests (5 AM New York time). Unused bonus fish don't carry over to the next day.
const DAILY_BONUS = { fish: 20, bananas: 5 };
const DAILY_QUEST_COUNT = 2;
const QUEST_TYPES = [
    { text: 'I\'m hungry. Can you catch me {n} fish?',   min: 15, max: 20 },
    { text: 'I\'m craving {fish}, can you get {n} for me?', min: 1,  max: 2, rarity: 'Rare' },
    { text: '{n} {fish} would hit the spot right now...', min: 2,  max: 4, rarity: 'Uncommon' },
    { text: 'I could go for {n} {fish}, could you help me?', min: 5, max: 8, rarity: 'Common' }
];
// Claude: Each quest pays QUEST_REWARD.base + QUEST_REWARD.perLevel x the player's level, up to QUEST_REWARD.max.
// Claude: Level 1: 108, level 25: 300, level 50: 500, level 82 and up: 750.
const QUEST_REWARD = { base: 100, perLevel: 8, max: 750 };
// Claude: Quests get harder at these levels: everyone gets the same quests, but amounts are multiplied by the player's tier.
// Claude: A player's tier is locked in for the day when their quests start, so leveling up mid-day never makes a quest harder.
const QUEST_TIERS = [
    { level: 1,   amount: 1 },
    { level: 25,  amount: 1.25 },
    { level: 50,  amount: 1.5 },
    { level: 100, amount: 2 }
];
const questReward = level => Math.min(QUEST_REWARD.max, QUEST_REWARD.base + QUEST_REWARD.perLevel * level);
// Claude: The tier number (1, 2, 3...) for a level.
const questTierFor = level => QUEST_TIERS.reduce((tier, t, i) => (level >= t.level ? i + 1 : tier), 1);
// Claude: How many a player at this tier needs for a quest with this base amount.
const questGoalFor = (goal, tier) => Math.round(goal * (QUEST_TIERS[tier - 1] || QUEST_TIERS[0]).amount);

// Claude: ── Contracts ─────────────────────────────────────────────────────────────────
// Claude: The kitty always offers one Easy, one Medium and one Hard contract. A player works on one at a time,
// Claude: as many as they like. Finishing or cancelling one replaces it right away, and every offer that isn't
// Claude: being worked on is replaced each day at 5 AM (an active contract is kept so nobody loses progress).
// Claude: Cancelling is allowed, but then the player waits CONTRACT_CANCEL_SECONDS before taking another one.
// Claude: reward: bananas at level 1. It grows with level: +1% per level, up to double at level 100 (CONTRACT_LEVEL_BONUS).
// Claude: worms: free Worms. goldenBait: free Golden Bait (uses).
// Claude: Speed bonus: finish within minutes (counted from accepting) for extra free bait, on top of the normal reward.
// Claude: It gives no bananas, so it barely changes the economy. bait is { baitId: uses }, for example { lure: 30 } is one Shiny Lure pack.
const CONTRACT_CANCEL_SECONDS = 3 * 60;
const CONTRACT_LEVEL_BONUS = { perLevel: 0.01, maxLevel: 100 };
const CONTRACTS = {
    easy:   { name: 'Easy',   reward: 50,  worms: 0,  speed: { minutes: 10, bait: { worms: 10 } } },
    medium: { name: 'Medium', reward: 125, worms: 5,  speed: { minutes: 25, bait: { worms: 20 } } },
    hard:   { name: 'Hard',   reward: 280, worms: 10, speed: { minutes: 45, bait: { lure: 30 } } }
};
// Claude: Very Hard: about once a week (VERY_HARD_CHANCE each day), the day's Hard contract is a Very Hard one instead.
// Claude: Only the 5 AM offer can be Very Hard; a Hard offer that replaces a finished or cancelled one is always normal.
const VERY_HARD = { name: 'Very Hard', reward: 350, worms: 10, goldenBait: 10, speed: { minutes: 85, bait: { golden: 10 } } };
const VERY_HARD_CHANCE = 1 / 7;
const CONTRACT_LEVELS = Object.keys(CONTRACTS);

// Claude: The kinds of goals. Each new offer picks one that has an amount for its difficulty ([smallest, biggest]).
// Claude:   any: any fish.   rarity: fish of that rarity.   fish: one random fish of that rarity (for example "Catch 3 Koi").
// Claude:   huge: HUGE fish.   big: fish bigger than the middle of their normal size range.
// Claude:   kinds: different kinds of fish.   bait: fish caught while using any bait.
// Claude: Amounts are for the Red Bobber. For rarity and fish goals, the amount is adjusted to the player's best bobber
// Claude: (rarer fish come more often with more luck), so contracts take about the same time at every stage of the game.
const CONTRACT_GOALS = [
    { kind: 'any',                       easy: [25, 30], medium: [65, 80], hard: [130, 150], veryhard: [250, 280] },
    { kind: 'rarity', rarity: 'Uncommon', easy: [6, 8],   medium: [16, 20], hard: [32, 38],   veryhard: [60, 70] },
    { kind: 'rarity', rarity: 'Rare',     easy: [2, 3],   medium: [6, 8],   hard: [13, 16],   veryhard: [25, 30] },
    { kind: 'rarity', rarity: 'Epic',                                       hard: [1, 1],     veryhard: [2, 3] },
    { kind: 'fish',   rarity: 'Common',   easy: [8, 10],  medium: [20, 25], hard: [40, 48] },
    { kind: 'fish',   rarity: 'Uncommon', easy: [3, 4],   medium: [8, 10],  hard: [16, 19],   veryhard: [30, 35] },
    { kind: 'fish',   rarity: 'Rare',                     medium: [3, 4],   hard: [6, 8],     veryhard: [13, 15] },
    { kind: 'huge',                      easy: [1, 1],   medium: [2, 3],   hard: [5, 6],     veryhard: [10, 12] },
    { kind: 'big',                       easy: [12, 15], medium: [32, 40], hard: [65, 75],   veryhard: [120, 140] },
    { kind: 'kinds',                     easy: [4, 4],   medium: [6, 6],   hard: [7, 7] },
    { kind: 'bait',                                      medium: [30, 40], hard: [60, 80],   veryhard: [120, 140] }
];

// Claude: The chance of each rarity with a bobber of this luck (no bait), so goals can be adjusted to it.
function rarityChances(luck) {
    const weights = rarities.map(r => (r.fish.length ? r.weight * Math.pow(luck, r.luckPower || 0) : 0));
    const total = weights.reduce((a, b) => a + b, 0);
    return Object.fromEntries(rarities.map((r, i) => [r.name, weights[i] / total]));
}
const RED_CHANCES = rarityChances(1);

// Claude: A new contract offer: { kind, rarity, fishId, goal, veryHard }. difficulty is 'easy', 'medium', 'hard' or 'veryhard'.
// Claude: luck is the player's best bobber, so rarity and fish goals take about as long as they would at the Red Bobber.
function newContractOffer(difficulty, luck = 1, random = Math.random) {
    const choices = CONTRACT_GOALS.filter(g => g[difficulty]);
    const g = choices[Math.floor(random() * choices.length)];
    const [min, max] = g[difficulty];
    let goal = min + Math.floor(random() * (max - min + 1));
    const offer = { kind: g.kind, rarity: g.rarity || null, fishId: null, goal, veryHard: difficulty === 'veryhard' };
    if (g.kind === 'fish') {
        const rarity = rarities.find(r => r.name === g.rarity);
        offer.fishId = rarity.fish[Math.floor(random() * rarity.fish.length)].id;
    }
    if (g.kind === 'rarity' || g.kind === 'fish') {
        offer.goal = Math.max(1, Math.round(goal * rarityChances(luck)[g.rarity] / RED_CHANCES[g.rarity]));
    }
    return offer;
}

// Claude: Every fish by id, for contract text and checks.
const FISH_BY_ID = Object.fromEntries(rarities.flatMap(r => r.fish.map(f => [f.id, { ...f, rarity: r.name }])));

// Claude: True if an offer from the database is still valid (older saves only had rarity and goal; those still work).
function validOffer(o) {
    if (!o || !Number.isInteger(o.goal) || o.goal <= 0) return false;
    const kind = o.kind || (o.rarity ? 'rarity' : 'any');
    if (kind === 'rarity') return rarities.some(r => r.name === o.rarity);
    if (kind === 'fish') return !!FISH_BY_ID[o.fishId];
    return ['any', 'huge', 'big', 'kinds', 'bait'].includes(kind);
}

// Claude: A player's contracts from their saved record. Missing or broken offers are replaced, and on a new day (5 AM)
// Claude: every offer except the active one is replaced. On that daily refresh, the Hard offer has VERY_HARD_CHANCE to be Very Hard.
// Claude: key makes the daily Very Hard roll the same for a player all day (so reloading can't reroll it).
// Claude: offers: one per difficulty. active: the difficulty being worked on (or null). progress: how far along it is.
// Claude: kinds: fish ids already counted for a "different kinds" contract. cooldownUntil: after cancelling, no new contract until then.
function contractsFrom(record, day, luck, key) {
    const saved = record && record.contracts && typeof record.contracts === 'object' ? record.contracts : {};
    const active = CONTRACT_LEVELS.includes(saved.active) ? saved.active : null;
    const newDay = saved.day !== day;
    const offers = {};
    for (const level of CONTRACT_LEVELS) {
        const o = saved.offers && saved.offers[level];
        if (validOffer(o) && (!newDay || level === active)) {
            offers[level] = { kind: o.kind || (o.rarity ? 'rarity' : 'any'), rarity: o.rarity || null, fishId: o.fishId || null,
                goal: o.goal, veryHard: o.veryHard === true && level === 'hard' };
            continue;
        }
        const veryHard = level === 'hard' && newDay && seededRandom('very hard ' + key + ' ' + day)() < VERY_HARD_CHANCE;
        offers[level] = newContractOffer(veryHard ? 'veryhard' : level, luck);
    }
    return {
        offers,
        active,
        progress: Math.max(0, Number(saved.progress) || 0),
        kinds: Array.isArray(saved.kinds) ? saved.kinds.filter(id => FISH_BY_ID[id]) : [],
        cooldownUntil: Number(saved.cooldownUntil) || 0,
        // Claude: When the active contract was accepted (milliseconds), for the speed bonus. 0 = unknown (no bonus).
        acceptedAt: active ? Number(saved.acceptedAt) || 0 : 0,
        day
    };
}

// Claude: The rewards for an offer at a player's level: { name, reward, worms, goldenBait }.
function contractInfo(level, offer, playerLevel) {
    const base = offer.veryHard ? VERY_HARD : CONTRACTS[level];
    const bonus = 1 + Math.min(playerLevel, CONTRACT_LEVEL_BONUS.maxLevel) * CONTRACT_LEVEL_BONUS.perLevel;
    return { name: base.name, reward: Math.round(base.reward * bonus), worms: base.worms || 0, goldenBait: base.goldenBait || 0,
        speed: base.speed || null };
}

// Claude: True if this catch counts toward the offer. kinds is the list of fish already counted for a "different kinds" goal.
function contractCounts(offer, fish, kinds) {
    switch (offer.kind) {
        case 'rarity': return fish.rarity === offer.rarity;
        case 'fish': return fish.id === offer.fishId;
        case 'huge': return fish.huge === true;
        case 'big': return fish.size > (fish.sizeRange[0] + fish.sizeRange[1]) / 2;
        case 'kinds': return !kinds.includes(fish.id);
        case 'bait': return !!fish.baitId;
        default: return true;
    }
}

// Claude: How a contract is written in the Quests window and the progress bar.
function contractText(offer) {
    const n = offer.goal;
    switch (offer.kind) {
        case 'rarity': return 'Catch ' + n + ' ' + offer.rarity + ' fish';
        case 'fish': return 'Catch ' + n + ' ' + FISH_BY_ID[offer.fishId].name;
        case 'huge': return 'Catch ' + n + ' HUGE fish';
        case 'big': return 'Catch ' + n + ' fish bigger than average';
        case 'kinds': return 'Catch ' + n + ' different kinds of fish';
        case 'bait': return 'Catch ' + n + ' fish using bait';
        default: return 'Catch ' + n + ' fish';
    }
}

// Claude: ── Christmas tree ──────────────────────────────────────────────────────────
// Claude: A tree in the middle of the beach gives each player one gift per day (days start at 5 AM New York time).
// Claude: TREE_LAST_DAY is the last day it's out (after that it disappears).
// Claude: TREE_GIFTS: a gift for a specific day; any day not listed gives TREE_DEFAULT_GIFT.
// Claude: A gift can have bananas, worms, golden (Golden Bait uses; 10 = 1 pack), mythicChum (count) and/or a hat (its id from HATS),
// Claude: for example { bananas: 500, worms: 10, hat: 'santa' }. Mythic Chums only come from gifts like this, never from quests or the shop.
// Claude: A free hat gets a red ! in the inventory. If they already own it, they just get the rest of the gift.
const TREE_LAST_DAY = '2027-01-04';
const TREE_DEFAULT_GIFT = { bananas: 150 };
const TREE_GIFTS = {
    '2026-12-24': { bananas: 150, hat: 'santa' },
    // Claude: Christmas 2026: 750 bananas, 10 Golden Bait uses (a 10-use pack) and 1 Mythic Chum.
    '2026-12-25': { bananas: 750, golden: 10, mythicChum: 1 },
    '2026-12-31': { bananas: 200, hat: '2027' },
    '2027-01-01':   { bananas: 750, golden: 25, hat: '2027' },
};
const treeOut = day => day <= TREE_LAST_DAY;
const treeGiftFor = day => TREE_GIFTS[day] || TREE_DEFAULT_GIFT;

// Claude: Today's quest day as "YYYY-MM-DD" in New York time. Before QUEST_RESET_HOUR it's still yesterday's quest day.
const nyClock = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
});
function questDay(time = Date.now()) {
    const parts = Object.fromEntries(nyClock.formatToParts(new Date(time)).map(p => [p.type, p.value]));
    let day = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
    if (Number(parts.hour) < QUEST_RESET_HOUR) day -= 86400000;
    return new Date(day).toISOString().slice(0, 10);
}

// Claude: When the current quest day ends (to the minute), so the page can show a countdown.
function nextQuestReset(now = Date.now()) {
    const today = questDay(now);
    let after = now;
    while (questDay(after) === today) after += 3600000;
    let before = after - 3600000;
    while (after - before > 60000) {
        const middle = before + Math.floor((after - before) / 2);
        if (questDay(middle) === today) before = middle;
        else after = middle;
    }
    // Claude: Quests always change on a whole minute, so this drops the leftover seconds.
    return after - (after % 60000);
}

// Claude: A random number generator that always gives the same numbers for the same seed,
// Claude: so every player (and every server restart) gets the same quests on the same day.
function seededRandom(text) {
    let seed = 2166136261;
    for (const c of text) seed = Math.imul(seed ^ c.charCodeAt(0), 16777619);
    return () => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Claude: The quests for one day. Remembered, so they're only worked out once per day.
const questCache = new Map();
function questsFor(day) {
    if (questCache.has(day)) return questCache.get(day);
    const random = seededRandom('quests ' + day);
    const pool = QUEST_TYPES.slice();
    const quests = [];
    while (quests.length < DAILY_QUEST_COUNT && pool.length > 0) {
        const type = pool.splice(Math.floor(random() * pool.length), 1)[0];
        const goal = type.min + Math.floor(random() * (type.max - type.min + 1));
        let fish = null;
        if (type.rarity) {
            const rarity = rarities.find(r => r.name === type.rarity);
            if (!rarity || rarity.fish.length === 0) continue;
            fish = rarity.fish[Math.floor(random() * rarity.fish.length)];
        }
        quests.push({
            // Claude: {n} is filled in per player, because amounts depend on their tier.
            text: type.text.replace('{fish}', fish ? fish.name : 'fish'),
            goal,
            fishId: fish ? fish.id : null,
            image: fish ? fish.image : null
        });
    }
    questCache.clear();
    questCache.set(day, quests);
    return quests;
}

// Claude: A player's quest progress for today, from their saved record (or fresh if it's from another day).
// Claude: tier is the player's quest tier, used when today's quests start (a saved tier for today is kept).
function dailyFrom(record, day, tier = 1) {
    const saved = record && record.daily;
    const count = questsFor(day).length;
    if (saved && saved.day === day && Array.isArray(saved.progress) && Array.isArray(saved.claimed)) {
        return {
            day,
            progress: Array.from({ length: count }, (_, i) => Number(saved.progress[i]) || 0),
            claimed: Array.from({ length: count }, (_, i) => saved.claimed[i] === true),
            bonus: Math.max(0, Number(saved.bonus) || 0),
            tier: Number.isInteger(saved.tier) && saved.tier >= 1 ? saved.tier : tier
        };
    }
    // Claude: bonus counts how many of today's bonus fish have been used.
    return { day, progress: Array(count).fill(0), claimed: Array(count).fill(false), bonus: 0, tier };
}

// Claude: ── Awards ────────────────────────────────────────────────────────────────────
// Claude: Goals with one or more stages. The server works out progress from what it already knows (catches, upgrades),
// Claude: and pays each stage only once per account, so editing the page can't claim or repeat them.
// Claude: Stages are collected in order: the award shows its next stage until every stage is collected, then shows Completed.
// Claude: To add an award, add a block with a new id. Never change an id once people have collected it.
// Claude: To add a stage, add it to the end of an award's list (never in the middle, or saved progress shifts).
// Claude: Each stage's progress gets this player's stats and returns a number; the stage is ready when it reaches goal.
// Claude: legacy lists the old one-stage award ids that now count as the first stages, so nobody collects them twice.
const AWARDS = [
    { id: 'catcher', legacy: ['first_catch', 'catch_5'], stages: [
        { name: 'Catch your first fish', goal: 1,      reward: 50,     progress: s => s.fishCaught },
        { name: 'Catch 5 fish',         goal:  5,      reward:  100,    progress: s => s.fishCaught },
        { name: 'Catch 100 fish',        goal: 100,    reward: 200,    progress: s => s.fishCaught },
        { name: 'Catch 500 fish',        goal: 500,    reward: 600,    progress: s => s.fishCaught },
        { name: 'Catch 1,000 fish',      goal: 1000,   reward: 1000,   progress: s => s.fishCaught },
        { name: 'Catch 5,000 fish',      goal: 5000,   reward: 3000,   progress: s => s.fishCaught },
        { name: 'Catch 10,000 fish',     goal: 10000,  reward: 8000,  progress: s => s.fishCaught },
        { name: 'Catch 25,000 fish',     goal: 25000,  reward: 20000,  progress: s => s.fishCaught },
        { name: 'Catch 50,000 fish',     goal: 50000,  reward: 50000,  progress: s => s.fishCaught },
        { name: 'Catch 100,000 fish',    goal: 100000, reward: 100000, progress: s => s.fishCaught }
    ] },
    { id: 'upgrader', legacy: ['first_upgrade'], stages: [
        { name: 'Buy your first rod upgrade',  goal: 1, reward: 100,  progress: s => s.upgradesBought },
        { name: 'Get any rod upgrade to level 10', goal: 10, reward: 500, progress: s => s.bestUpgradeLevel },
        { name: 'Fully max out a fishing rod', goal: 3, reward: 1500, progress: s => s.mostUpgradesMaxed }
    ] },
    { id: 'lucky', legacy: [], stages: [
        { name: 'Catch your first Epic fish',      goal: 1, reward: 100,  progress: s => s.epicsCaught },
        { name: 'Catch your first Legendary fish', goal: 1, reward: 1000, progress: s => s.legendariesCaught },
        { name: 'Catch your first Mythic fish',    goal: 1, reward: 5000, progress: s => s.mythicsCaught }
    ] },
    { id: 'baiter', legacy: [], stages: [
        { name: 'Buy your first bait',         goal: 1,    reward: 25,   progress: s => s.baitsBought },
        { name: 'Catch 100 fish using bait',   goal: 100,  reward: 100,  progress: s => s.baitFish },
        { name: 'Catch 500 fish using bait',   goal: 500,  reward: 300,  progress: s => s.baitFish },
        { name: 'Catch 2,000 fish using bait', goal: 2000, reward: 1000, progress: s => s.baitFish }
    ] },
    { id: 'chummer', legacy: [], stages: [
        { name: 'Chum the water for everyone', goal: 1,  reward: 50,  progress: s => s.chumsBought },
        { name: 'Chum the water 10 times',     goal: 10, reward: 300, progress: s => s.chumsBought }
    ] },
    { id: 'questor', legacy: [], stages: [
        { name: 'Finish a daily quest',     goal: 1,   reward: 50,   progress: s => s.questsDone },
        { name: 'Finish 10 daily quests',   goal: 10,  reward: 200,  progress: s => s.questsDone },
        { name: 'Finish 30 daily quests',   goal: 30,  reward: 500,  progress: s => s.questsDone },
        { name: 'Finish 100 daily quests',  goal: 100, reward: 1500, progress: s => s.questsDone },
        { name: 'Finish 365 daily quests',  goal: 365, reward: 5000, progress: s => s.questsDone }
    ] },
    { id: 'pedia', legacy: ['open_pedia'], stages: [
        { name: 'Open the Critterpedia', goal: 1, reward: 25, progress: s => (s.openedPedia ? 1 : 0) }
    ] }
];

// Claude: How many stages of each award a player has collected, by award id.
// Claude: Players who collected the old one-stage awards get those counted as the matching first stages.
function stagesFrom(record) {
    const saved = record && record.awardStages && typeof record.awardStages === 'object' ? record.awardStages : {};
    const old = Array.isArray(record && record.awards) ? record.awards : [];
    const stages = {};
    for (const award of AWARDS) {
        // Claude: The furthest old award they collected; the ones before it count as collected too.
        const fromOld = award.legacy.reduce((count, oldId, i) => (old.includes(oldId) ? i + 1 : count), 0);
        const count = Math.max(Number(saved[award.id]) || 0, fromOld);
        stages[award.id] = Math.min(count, award.stages.length);
    }
    return stages;
}
// how many fish of one rarity a player has caught
function caughtOfRarity(catches, rarityName) {
    const rarity = rarities.find(r => r.name === rarityName);
    if (!rarity) return 0;
    return rarity.fish.reduce((total, f) => total + (Number(catches[f.id]) || 0), 0);
}

// Claude: Adds up every number in an object, ignoring anything that isn't a number.
function sumOf(obj) {
    return Object.values(obj || {}).reduce((total, n) => total + (Number(n) || 0), 0);
}

// Claude: ── Levels ────────────────────────────────────────────────────────────────────
// Claude: Players earn XP for every fish (rarer fish give more) and level up from 1 to MAX_LEVEL.
// Claude: Levels don't give bananas; they change the color of your name (see LEVEL_COLORS in index.html).
// Claude: XP is worked out here on the server, so editing the page can't change anyone's level.
const MAX_LEVEL = 999;
const XP_BY_RARITY = { Common: 1, Uncommon: 2, Rare: 4, Epic: 15, Legendary: 60, Mythic: 150 };
// Claude: XP needed to go from one level to the next. Each level takes a little longer than the one before.
// Claude: With these numbers: level 10 in about 2 hours of fishing, 100 in about 60, 500 in about 640, 999 in about 2,000.
const xpForNext = level => Math.round(20 + 25 * Math.pow(level, 0.7));
// Claude: Everyone online is told when someone reaches a multiple of this (when their name color changes).
const LEVEL_ANNOUNCE_EVERY = 50;
// Claude: LEVEL_XP[level] is the total XP needed to reach that level.
const LEVEL_XP = [0, 0];
for (let level = 1; level < MAX_LEVEL; level++) LEVEL_XP.push(LEVEL_XP[level] + xpForNext(level));

// Claude: A player's level from their total XP, plus how far they are into it (for the XP bar).
function levelInfo(xp) {
    xp = Math.max(0, Number(xp) || 0);
    let low = 1, high = MAX_LEVEL;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (LEVEL_XP[middle] <= xp) low = middle;
        else high = middle - 1;
    }
    const level = low;
    if (level >= MAX_LEVEL) return { level, xp, into: 0, need: 0 };
    return { level, xp, into: xp - LEVEL_XP[level], need: LEVEL_XP[level + 1] - LEVEL_XP[level] };
}

// Claude: XP for every fish a player has already caught, for players from before levels existed.
function xpFromCatches(catches) {
    let total = 0;
    for (const r of rarities) {
        for (const f of r.fish) total += (Number(catches && catches[f.id]) || 0) * (XP_BY_RARITY[r.name] || 1);
    }
    return total;
}

// Claude: ── Chat ──────────────────────────────────────────────────────────────────────
// Claude: Only logged-in players can send messages; everyone can read them. Nothing is saved in the database:
// Claude: the last CHAT_HISTORY messages are kept in memory so new players see recent chat (lost if the server restarts).
// Claude: To mute someone, set chatMuted: true on their user in MongoDB (and false or delete it to unmute).
const CHAT_MAX_LENGTH = 100;
const CHAT_COOLDOWN_MS = 2000;
const CHAT_HISTORY = 30;
// Claude: Words that are replaced with *** in chat. Add more in lowercase. Whole words only, so "class" is fine.
const CHAT_BANNED_WORDS = [
    'fuck', 'fucking', 'fucker', 'fucked', 'shit', 'shitty', 'bitch', 'bitches', 'asshole', 'bastard',
    'dick', 'dickhead', 'pussy', 'cunt', 'whore', 'slut', 'retard', 'retarded'
];
const chatBannedPattern = new RegExp('\\b(' + CHAT_BANNED_WORDS.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'gi');
const chatHistory = [];

// Claude: Cleans up a chat message: removes invisible and control characters, extra spaces and banned words.
// Claude: Returns null if nothing is left.
function cleanChat(text) {
    if (typeof text !== 'string') return null;
    const cleaned = text
        .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, CHAT_MAX_LENGTH)
        .replace(chatBannedPattern, word => '*'.repeat(word.length));
    return cleaned || null;
}

// Claude: Sends a chat line to everyone and remembers it for players who join later.
function addChat(entry) {
    chatHistory.push(entry);
    if (chatHistory.length > CHAT_HISTORY) chatHistory.shift();
    broadcast({ type: 'chat', ...entry });
}

// Claude: ── Leaderboard ───────────────────────────────────────────────────────────────
// Claude: Weeks start Sunday at QUEST_RESET_HOUR (5 AM New York time). Only logged-in players are on it (guests aren't saved).
// Claude: It's worked out at most once every LEADERBOARD_SECONDS and shared, so many players opening it doesn't slow the database.
const LEADERBOARD_SIZE = 10;
const LEADERBOARD_SECONDS = 30;
let leaderboardCache = null, leaderboardAt = 0;

// Claude: This week's id: the date of the Sunday it started, like "2026-12-13".
function weekKey(time = Date.now()) {
    const day = new Date(questDay(time) + 'T00:00:00Z');
    day.setUTCDate(day.getUTCDate() - day.getUTCDay());
    return day.toISOString().slice(0, 10);
}

// Claude: When this week's leaderboard resets (the next Sunday's quest reset).
function nextWeekReset(now = Date.now()) {
    const week = weekKey(now);
    let t = nextQuestReset(now);
    while (weekKey(t) === week) t = nextQuestReset(t + 1000);
    return t;
}

// Claude: Rarities from most common to rarest, for comparing catches.
const rarityRank = name => rarities.findIndex(r => r.name === name);

// Claude: Saves a catch as this week's biggest or rarest, if it beats the current one.
// Claude: The check happens inside the database, so two catches at the same moment can't overwrite a better one.
async function recordWeeklyCatch(entry) {
    const week = weekKey();
    await weeklyDb.updateOne({ _id: week }, { $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    const biggest = await weeklyDb.updateOne(
        { _id: week, $or: [{ biggest: null }, { 'biggest.size': { $lt: entry.size } }] },
        { $set: { biggest: entry } }
    );
    // Claude: Rarest is the rarest rarity; between two of the same rarity, the bigger one.
    const score = rarityRank(entry.rarity) * 100000 + entry.size;
    const rarest = await weeklyDb.updateOne(
        { _id: week, $or: [{ rarest: null }, { 'rarest.score': { $lt: score } }] },
        { $set: { rarest: { ...entry, score } } }
    );
    if (biggest.modifiedCount || rarest.modifiedCount) leaderboardAt = 0;
}

async function getLeaderboard() {
    if (leaderboardCache && Date.now() - leaderboardAt < LEADERBOARD_SECONDS * 1000) return leaderboardCache;
    const week = weekKey();
    // Claude: The top players by one saved number, highest first.
    const top = async (filter, field, read) => (await usersDb.find(filter, { projection: { name: 1, [field]: 1 } })
        .sort({ [field]: -1 }).limit(LEADERBOARD_SIZE).toArray())
        .map(u => ({ name: u.name, value: read(u) }));
    const records = await weeklyDb.findOne({ _id: week });
    leaderboardCache = {
        resetsAt: nextWeekReset(),
        thisWeek: await top({ 'weekly.week': week, 'weekly.fish': { $gt: 0 } }, 'weekly.fish', u => u.weekly.fish),
        allTime: await top({ fishCaught: { $gt: 0 } }, 'fishCaught', u => u.fishCaught),
        biggest: records && records.biggest ? records.biggest : null,
        rarest: records && records.rarest ? records.rarest : null
    };
    leaderboardAt = Date.now();
    return leaderboardCache;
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

// Claude: Creates a login session for a player and returns the cookie that holds it.
async function createSessionCookie(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    await sessionsDb.insertOne({ _id: token, userId, createdAt: new Date() });
    return `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}`;
}

// Claude: Finds the logged-in user from their session cookie, or returns null for guests.
async function getUser(req) {
    const token = getCookie(req, 'session');
    if (!token) return null;
    const session = await sessionsDb.findOne({ _id: token });
    if (!session) return null;
    return usersDb.findOne({ _id: session.userId });
}

app.get('/ping', (req, res) => res.type('text').send('ok'));
app.use(express.static(__dirname));

// Claude: ── Google login ────────────────────────────────────────────────────────────
// Claude: The player signs in with Google in their own browser. The page then sends Google's signed proof ("credential")
// Claude: here, and the server checks the signature before trusting it.

// Claude: Old links to /login open the sign-in window on the game page.
app.get('/login', (req, res) => res.redirect('/?signin=1'));

// Claude: The client ID isn't a secret; the page needs it to show Google's button.
app.get('/auth/config', (req, res) => res.json({ clientId: GOOGLE_CLIENT_ID || null }));

// Claude: Only accepts requests sent by the game's own page, so another website can't log someone in without them knowing.
function fromOurPage(req) {
    if (!req.is('application/json')) return false;
    const origin = req.get('origin');
    if (!origin) return true;
    try { return new URL(origin).host === req.get('host'); } catch { return false; }
}

// Claude: Returns Google's id for this player, or null if the proof is fake, expired or made for another website.
// Claude: Only the id is used. Their real name and email are never saved.
async function googleIdFrom(credential) {
    if (!GOOGLE_CLIENT_ID || typeof credential !== 'string') return null;
    try {
        const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
        return ticket.getPayload().sub || null;
    } catch (err) {
        console.log('Google login rejected:', err.message.slice(0, 200));
        return null;
    }
}

async function logIn(res, userId, extra) {
    res.setHeader('Set-Cookie', await createSessionCookie(userId));
    res.json({ ok: true, ...extra });
}

const authBody = express.json({ limit: '10kb' });

// Claude: Step 1: sign in. Known Google accounts log straight in. Someone still logged in from the Discord days gets their
// Claude: account linked. Anyone else is asked for a code or a nickname (see /auth/google/finish).
app.post('/auth/google', authBody, async (req, res) => {
    try {
        if (!fromOurPage(req)) return res.status(403).json({ error: 'Please sign in from the game page.' });
        const sub = await googleIdFrom(req.body.credential);
        if (!sub) return res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
        const known = await usersDb.findOne({ googleSub: sub });
        if (known) return await logIn(res, known._id);
        const current = await getUser(req);
        if (current && !current.googleSub) {
            await usersDb.updateOne({ _id: current._id, googleSub: { $exists: false } }, { $set: { googleSub: sub } });
            return await logIn(res, current._id, { linked: true });
        }
        res.json({ needsAccount: true });
    } catch (err) {
        console.error('Google login failed:', err);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

// Claude: A nickname is 2 to 16 letters, numbers, spaces or _ -, with no banned words, not a "Guest" name and not taken.
async function checkNickname(raw) {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!/^[A-Za-z0-9 _-]{2,16}$/.test(name)) return { error: 'Use 2 to 16 letters, numbers, spaces, _ or -.' };
    const lower = name.toLowerCase();
    const squashed = lower.replace(/[ _-]/g, '');
    if (cleanChat(name) !== name || cleanChat(squashed) !== squashed || squashed.startsWith('guest')) {
        return { error: "You can't use that name." };
    }
    const everyone = await usersDb.find({}, { projection: { name: 1 } }).toArray();
    if (everyone.some(u => String(u.name || '').toLowerCase() === lower)) return { error: 'That name is taken.' };
    return { name };
}

// Claude: Step 2, for a Google account the game hasn't seen: either a code (keep old Discord progress) or a nickname (new player).
app.post('/auth/google/finish', authBody, async (req, res) => {
    try {
        if (!fromOurPage(req)) return res.status(403).json({ error: 'Please sign in from the game page.' });
        const { credential, code, nickname } = req.body;
        const sub = await googleIdFrom(credential);
        if (!sub) return res.status(401).json({ error: 'Google sign-in expired. Please sign in again.' });
        const known = await usersDb.findOne({ googleSub: sub });
        if (known) return await logIn(res, known._id);

        if (code) {
            const cleanCode = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
            // Claude: findOneAndDelete makes sure each code works only once.
            const found = await linkCodesDb.findOneAndDelete({ _id: cleanCode });
            if (!found) return res.status(400).json({ error: "That code doesn't work. Check it, or ask for a new one." });
            const result = await usersDb.updateOne({ _id: found.userId, googleSub: { $exists: false } }, { $set: { googleSub: sub } });
            if (!result.modifiedCount) return res.status(400).json({ error: 'That account is already linked to Google.' });
            return await logIn(res, found.userId, { linked: true });
        }

        const checked = await checkNickname(nickname);
        if (checked.error) return res.status(400).json({ error: checked.error });
        const userId = 'g-' + crypto.randomBytes(12).toString('hex');
        await usersDb.insertOne({ _id: userId, googleSub: sub, name: checked.name, bananas: 0 });
        await logIn(res, userId);
    } catch (err) {
        console.error('Finishing Google login failed:', err);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
});

// Claude: For you only: makes a one-time code that moves an old account to Google. Open in your browser:
// Claude: /admin/link-code?key=YOUR_ADMIN_KEY&user=THEIR_DISCORD_ID
// Claude: Only send a code to the Discord account with that ID, because whoever has the code gets the account.
app.get('/admin/link-code', async (req, res) => {
    try {
        const given = Buffer.from(String(req.query.key || ''));
        const real = Buffer.from(ADMIN_KEY || '');
        // Claude: A missing or short ADMIN_KEY turns this page off.
        if (real.length < 16 || given.length !== real.length || !crypto.timingSafeEqual(given, real)) return res.status(404).send('Not found');
        const user = await usersDb.findOne({ _id: String(req.query.user || '') });
        if (!user) return res.type('text').send('No player has that ID.');
        if (user.googleSub) return res.type('text').send(user.name + ' is already linked to Google.');
        // Claude: 10 characters, leaving out look-alikes such as O and 0.
        const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const code = Array.from({ length: 10 }, () => letters[crypto.randomInt(letters.length)]).join('');
        await linkCodesDb.insertOne({ _id: code, userId: user._id, createdAt: new Date() });
        res.set('Cache-Control', 'no-store').type('text').send('Code for ' + user.name + ': ' + code + ' (works once, for 7 days)');
    } catch (err) {
        console.error('Making a link code failed:', err);
        res.status(500).send('Something went wrong.');
    }
});

// Claude: Logs out by deleting the session. Link to /logout from the page if you want a logout button.
app.get('/logout', async (req, res) => {
    const token = getCookie(req, 'session');
    try {
        if (token) await sessionsDb.deleteOne({ _id: token });
    } catch (err) {
        console.error('Logout failed to delete the session:', err);
    }
    res.setHeader('Set-Cookie', 'session=; Path=/; Max-Age=0');
    res.redirect('/');
});

// Claude: How many spawn spots there are. Keep this the same as the number of entries in shorePoints in index.html.
const SPOT_COUNT = 12;

// Claude: Limits against spam and cheating.
const MAX_MESSAGES_PER_SECOND = 20;   // more than this from one player is ignored
const CAST_COOLDOWN_MS = 300;         // fastest allowed recast
const GAME_WIDTH = 880, GAME_HEIGHT = 520;

// Claude: The server decides when fish bite, so players can't shorten the wait by editing the page.
// Claude: How long after a bite a catch still counts: the time to tap the ! (from the Quick Reflexes upgrade),
// Claude: plus this much for the minigame bar (about 1.2s) and slow connections.
const CATCH_EXTRA_MS = 4500;

// Claude: Limits per IP address. People on the same Wi-Fi share one address, so these are generous.
const MAX_CONNECTIONS_PER_IP = 10;        // open at the same time
const MAX_NEW_CONNECTIONS_PER_MINUTE = 30;

// Claude: Open connections per address, and new connections per address in the current minute.
const openPerIp = new Map();
const newPerIp = new Map();   // ip -> { windowStart, count }

// Claude: The player's real IP address. Render sits behind Cloudflare, which puts it in True-Client-IP,
// Claude: and players can't fake that one. The others are only used when testing on your own computer.
function clientIp(req) {
    return req.headers['true-client-ip']
        || (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
        || req.socket.remoteAddress;
}

// Claude: Forgets old per-minute counts every few minutes, so the list doesn't keep growing.
setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of newPerIp) {
        if (now - entry.windowStart > 60000) newPerIp.delete(ip);
    }
}, 5 * 60000);

// Claude: The shoreline, the same points as shorePoints in index.html (fractions of the game's width and height).
// Claude: If you change one, change the other to match.
const SHORE_POINTS = [
    { x: 0.05, y: 0.63 },
    { x: 0.25, y: 0.56 },
    { x: 0.45, y: 0.52 },
    { x: 0.60, y: 0.46 },
    { x: 0.78, y: 0.52 },
    { x: 0.92, y: 0.60 }
];

// Claude: How far down the water starts at a spot across the beach (normX goes from 0 on the left to 1 on the right).
function shoreY(normX) {
    for (let i = 0; i < SHORE_POINTS.length - 1; i++) {
        const p1 = SHORE_POINTS[i], p2 = SHORE_POINTS[i + 1];
        if (normX >= p1.x && normX <= p2.x) {
            return p1.y + (normX - p1.x) / (p2.x - p1.x) * (p2.y - p1.y);
        }
    }
    return 0.55;
}

// Claude: True if (x, y) is in the water, using the same rule as the page (a little below the shoreline).
function inWater(x, y) {
    return y > shoreY(x / GAME_WIDTH) * GAME_HEIGHT + 15;
}

// Claude: True if (x, y) is a real number inside the game area.
function validSpot(x, y) {
    return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= GAME_WIDTH && y >= 0 && y <= GAME_HEIGHT;
}

// Claude: Everyone currently online, by id: { spot, label } is the shore point they're standing on and their name tag.
const players = {};
let nextId = 1;

// Claude: Which connection each logged-in account is playing on: user id -> { ws, id }.
// Claude: Only one connection per account is allowed, so a new one replaces the old one.
const onlineUsers = new Map();

// Claude: Disconnects an older connection of the same account. Their login is kept, so they can reconnect without signing in again.
function kickConnection(old) {
    // Claude: Removes them from the beach right away, so their spot is free for the new connection.
    if (players[old.id]) {
        delete players[old.id];
        broadcast({ type: 'leave', id: old.id });
    }
    if (old.ws.readyState === 1) old.ws.send(JSON.stringify({ type: 'kicked' }));
    old.ws.close(4000, 'Playing on another device');
}


function pickSpot() {
    const taken = Object.values(players).map(p => p.spot);
    const free = [];
    for (let i = 0; i < SPOT_COUNT; i++) {
        if (!taken.includes(i)) free.push(i);
    }
    // Claude: Spread-out spots are free spots with nobody right next to them (on either side).
    const spread = free.filter(i => !taken.includes(i - 1) && !taken.includes(i + 1));
    const choices = spread.length > 0 ? spread : free.length > 0 ? free : [...Array(SPOT_COUNT).keys()];
    return choices[Math.floor(Math.random() * choices.length)];
}

wss.on('connection', (ws, req) => {
    // Claude: Turns away an address that has too many connections open, or opened too many in the last minute.
    const ip = clientIp(req);
    const now = Date.now();
    let recent = newPerIp.get(ip);
    if (!recent || now - recent.windowStart > 60000) {
        recent = { windowStart: now, count: 0 };
        newPerIp.set(ip, recent);
    }
    recent.count++;
    const open = openPerIp.get(ip) || 0;
    if (open >= MAX_CONNECTIONS_PER_IP || recent.count > MAX_NEW_CONNECTIONS_PER_MINUTE) {
        ws.close(1008, 'Too many connections');
        return;
    }
    openPerIp.set(ip, open + 1);
    ws.once('close', () => {
        const left = (openPerIp.get(ip) || 1) - 1;
        if (left <= 0) openPerIp.delete(ip);
        else openPerIp.set(ip, left);
    });

    const id = nextId++;
    // Claude: Starts looking up who this is right away. Messages wait for it before doing anything.
    const userReady = getUser(req).catch(() => null);
    // Claude: Guests' bananas live only here and are lost when they disconnect.
    let bananas = 0;
    // Claude: How many of each fish this player has caught, by fish id. Saved for logged-in players; guests lose it when they leave.
    let catches = {};
    // Claude: Owned bobbers, the equipped bobber and rod, and upgrade levels. Saved for logged-in players; guests lose it when they leave.
    let gear = gearFrom(null);
    // Claude: How many stages of each award this player has collected, and whether they've opened the Critterpedia. Saved for logged-in players.
    let claimed = stagesFrom(null);
    let openedPedia = false;
    // Claude: Today's quest progress. savedDay is which day is in the database, so a new day gets saved before progress is added.
    let daily = dailyFrom(null, questDay(), 1);
    let savedDay = null;
    // Claude: True between a cast and a catch, so each cast can only catch one fish.
    let casting = false;
    // Claude: The fish on the line: picked when it bites (so the minigame can be harder for rare fish), caught if the player wins.
    let hookedFish = null;
    // Claude: This player's biggest of each fish, by fish id (in inches). Saved for logged-in players.
    let records = {};
    // Claude: Counts for awards: bait packs bought, fish caught using bait, chums bought, daily quests finished. Saved for logged-in players.
    let counts = { baitsBought: 0, baitFish: 0, chumsBought: 0, questsDone: 0 };
    const countsFrom = record => ({
        baitsBought: Number(record && record.baitsBought) || 0,
        baitFish: Number(record && record.baitFish) || 0,
        chumsBought: Number(record && record.chumsBought) || 0,
        questsDone: Number(record && record.questsDone) || 0
    });
    // Claude: The day this player last opened a tree gift ("YYYY-MM-DD"). Saved for logged-in players as treeDay.
    let treeDay = null;
    // Claude: This player's contracts (see CONTRACTS). Saved for logged-in players.
    let contracts = contractsFrom(null, questDay(), 1, 'guest ' + id);
    // Claude: Which week this player's weekly fish count in the database belongs to (so a new week starts from 0).
    let savedWeek = null;
    // Claude: When this player last asked for the leaderboard, to stop spam.
    let lastLeaderboardAt = 0;
    // Claude: This player's total XP (logged-in players only; guests have no level), and when they last sent a chat message.
    let xp = 0;
    let lastChatAt = 0;
    const myLevel = () => (user0 ? levelInfo(xp).level : null);
    // Claude: The level used for quest and contract rewards (guests count as level 1).
    const rewardLevel = () => levelInfo(xp).level;
    const myTier = () => questTierFor(rewardLevel());
    // Claude: The luck of the best bobber this player owns, so contract goals can be adjusted to it.
    const bestLuck = () => Math.max(1, ...gear.bobbers.map(bid => (BOBBERS.find(b => b.id === bid) || { luck: 1 }).luck));
    const loadContracts = record => contractsFrom(record, questDay(), bestLuck(), user0 ? user0._id : 'guest ' + id);
    let user0 = null;
    // Claude: Tells the page this player's level and XP bar.
    const sendXp = () => {
        if (user0 && ws.readyState === 1) ws.send(JSON.stringify({ type: 'xp', ...levelInfo(xp), max: MAX_LEVEL }));
    };
    // Claude: After XP changes: the player gets a chat line for a level-up, everyone else's page updates their name tag,
    // Claude: and reaching a multiple of LEVEL_ANNOUNCE_EVERY is announced to everyone.
    const checkLevelUp = () => {
        if (!user0) return;
        const level = levelInfo(xp).level;
        const before = players[id] ? players[id].level : level;
        if (players[id] && level > before) {
            players[id].level = level;
            broadcast({ type: 'level', id, level }, ws);
            chatToMe('You reached level ' + level + '!');
            if (Math.floor(level / LEVEL_ANNOUNCE_EVERY) > Math.floor(before / LEVEL_ANNOUNCE_EVERY)) {
                addChat({ system: true, text: user0.name + ' reached level ' + level + '!', at: Date.now() });
            }
        }
        sendXp();
    };
    // Claude: A chat line only this player sees (errors, their own level-ups).
    const chatToMe = text => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'chat', system: true, text }));
    };
    // Claude: True while a join is being set up, so a second join message can't start another one.
    let joining = false;

    // Claude: Helpers for this player's equipped items and upgrade levels.
    const equippedBobber = () => BOBBERS.find(b => b.id === gear.bobber) || BOBBERS[0];
    const equippedRod = () => RODS.find(r => r.id === gear.rod) || RODS[0];
    const levelOf = stat => {
        const rod = equippedRod();
        const level = Number((gear.rods[rod.id] || {})[stat]) || 0;
        return Math.max(0, Math.min(level, rod.upgrades[stat].costs.length));
    };
    const upgradeValue = stat => equippedRod().upgrades[stat].values[levelOf(stat)];
    // Claude: Everything the page needs to show the shop and play with the right upgrades.
    const sendGear = () => ws.send(JSON.stringify({
        type: 'gear', bananas,
        bobbers: gear.bobbers, bobber: gear.bobber, rod: gear.rod,
        levels: { wait: levelOf('wait'), bar: levelOf('bar'), window: levelOf('window') },
        zoneWidth: upgradeValue('bar'),
        biteWindow: upgradeValue('window'),
        baits: gear.baits, bait: gear.bait,
        rodsOwned: gear.rodsOwned, hats: gear.hats, hat: gear.hat,
        newItems: gear.newItems, mythicChums: gear.mythicChums
    }));
    // Claude: Tells everyone else this player's rod or hat changed, so it's drawn right on the beach.
    const showLook = () => {
        if (!players[id]) return;
        players[id].rod = gear.rod;
        players[id].hat = gear.hat;
        broadcast({ type: 'look', id, rod: gear.rod, hat: gear.hat }, ws);
    };
    // Claude: This player's stats for awards, worked out from what the server already has.
    const awardStats = () => {
        // Claude: For each rod: its saved upgrade levels, kept within each upgrade's real range.
        const rodLevels = RODS.map(rod => Object.entries(rod.upgrades).map(([stat, up]) => {
            const level = Number((gear.rods[rod.id] || {})[stat]) || 0;
            return { level: Math.max(0, Math.min(level, up.costs.length)), max: up.costs.length };
        }));
        const all = rodLevels.flat();
        return {
            fishCaught: sumOf(catches),
            epicsCaught: caughtOfRarity(catches, 'Epic'),
            legendariesCaught: caughtOfRarity(catches, 'Legendary'),
            mythicsCaught: caughtOfRarity(catches, 'Mythic'),
            upgradesBought: all.reduce((total, u) => total + u.level, 0),
            bestUpgradeLevel: Math.max(0, ...all.map(u => u.level)),
            // Claude: The most upgrades maxed on any one rod (3 means a Basic Rod with everything at max).
            mostUpgradesMaxed: Math.max(0, ...rodLevels.map(rod => rod.filter(u => u.level >= u.max).length)),
            openedPedia,
            ...counts
        };
    };
    // Claude: Every award with this player's progress, so the page can show progress, Collect or Completed.
    // Claude: Starts a fresh set of quest progress when the quest day has changed.
    const refreshDaily = () => {
        const today = questDay();
        if (daily.day !== today) daily = dailyFrom(null, today, myTier());
        return questsFor(today);
    };
    // Claude: Saves a fresh quest day to the database before any progress for it is saved.
    const saveDailyDay = async userId => {
        if (savedDay === daily.day) return;
        await usersDb.updateOne({ _id: userId }, { $set: { daily: { day: daily.day, progress: [...daily.progress], claimed: [...daily.claimed], bonus: daily.bonus, tier: daily.tier } } });
        savedDay = daily.day;
    };
    // Claude: Tells the page whether the tree is out today and whether this player's gift is waiting.
    const sendTree = () => {
        if (ws.readyState !== 1) return;
        const day = questDay();
        ws.send(JSON.stringify({ type: 'tree', out: treeOut(day), ready: treeOut(day) && treeDay !== day, resetsAt: nextQuestReset() }));
    };
    // Claude: Today's quests with this player's progress, and when they reset.
    const sendQuests = () => {
        const quests = refreshDaily();
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify({
            type: 'quests',
            resetsAt: nextQuestReset(),
            bonusLeft: Math.max(0, DAILY_BONUS.fish - daily.bonus),
            bonus: DAILY_BONUS,
            tier: daily.tier,
            // Claude: The level where quests get harder next (null at the last tier).
            nextTierLevel: QUEST_TIERS[daily.tier] ? QUEST_TIERS[daily.tier].level : null,
            quests: quests.map((q, i) => {
                const goal = questGoalFor(q.goal, daily.tier);
                return {
                    text: q.text.replace('{n}', goal), goal, reward: questReward(rewardLevel()), image: q.image,
                    progress: Math.min(daily.progress[i], goal),
                    claimed: daily.claimed[i]
                };
            })
        }));
    };
    // Claude: Checks every minute whether the quest day changed, so players who stay online get the new quests at 5 AM.
    let questDaySent = null;
    const questTimer = setInterval(() => {
        if (players[id] && questDay() !== questDaySent) {
            questDaySent = questDay();
            sendQuests();
            sendTree();
            refreshContractsForNewDay();
        }
    }, 60000);

    const sendAwards = () => {
        const stats = awardStats();
        ws.send(JSON.stringify({
            type: 'awards',
            awards: AWARDS.map(a => {
                const done = claimed[a.id] >= a.stages.length;
                // Claude: The stage to show: the next one to collect, or the last one once everything is collected.
                const stage = a.stages[Math.min(claimed[a.id], a.stages.length - 1)];
                return {
                    id: a.id, name: stage.name, reward: stage.reward, goal: stage.goal,
                    progress: Math.min(stage.progress(stats), stage.goal),
                    stage: Math.min(claimed[a.id] + 1, a.stages.length), stages: a.stages.length,
                    done
                };
            })
        }));
    };
    const shopError = message => ws.send(JSON.stringify({ type: 'shop_error', message }));
    // Claude: After a purchase is refused, reloads the real numbers from the database so the page shows the truth.
    const reloadUser = async userId => {
        const fresh = await usersDb.findOne({ _id: userId });
        if (fresh) {
            bananas = fresh.bananas;
            gear = gearFrom(fresh);
            catches = fresh.catches || {};
            claimed = stagesFrom(fresh);
            openedPedia = fresh.openedPedia === true;
            counts = countsFrom(fresh);
            daily = dailyFrom(fresh, questDay(), myTier());
            savedDay = fresh.daily && fresh.daily.day === daily.day ? daily.day : null;
            records = fresh.records || {};
            contracts = loadContracts(fresh);
        }
    };
    // Claude: The contracts the kitty is offering, which one is active and how far along it is.
    // Claude: At 5 AM, replaces the offers that aren't being worked on, saves them and shows them.
    const refreshContractsForNewDay = async () => {
        if (contracts.day === questDay()) return;
        const fresh = loadContracts({ contracts });
        const user = await userReady;
        if (user) {
            try {
                const updated = await saveContracts(user._id, contracts.active, { $set: { contracts: fresh } });
                contracts = updated ? loadContracts(updated) : fresh;
            } catch (err) {
                console.error('Refreshing contracts failed:', err);
                return;
            }
        } else {
            contracts = fresh;
        }
        sendContracts();
    };
    const sendContracts = () => {
        if (ws.readyState !== 1) return;
        const offers = {};
        for (const level of CONTRACT_LEVELS) {
            const o = contracts.offers[level], c = contractInfo(level, o, rewardLevel());
            offers[level] = { name: c.name, text: contractText(o), goal: o.goal, reward: c.reward, worms: c.worms,
                goldenBait: c.goldenBait, veryHard: o.veryHard, speed: c.speed };
        }
        ws.send(JSON.stringify({
            type: 'contracts', offers, active: contracts.active,
            progress: contracts.active ? Math.min(contracts.progress, contracts.offers[contracts.active].goal) : 0,
            cooldownUntil: contracts.cooldownUntil,
            acceptedAt: contracts.acceptedAt
        }));
    };
    // Claude: Saves the whole contracts record (after accepting, cancelling or collecting), only if it's still in the state
    // Claude: the server expected, so two tabs can't both do it. Returns the updated user, or null if it changed meanwhile.
    const saveContracts = (userId, expectActive, update) => usersDb.findOneAndUpdate(
        { _id: userId, 'contracts.active': expectActive },
        update,
        { returnDocument: 'after' }
    );

    // Claude: For the spam limits: messages in the current second, and when this player last cast.
    let windowStart = 0, messageCount = 0, lastCastAt = 0;
    // Claude: The timer for this player's next bite, and when the last bite happened (0 = no bite right now).
    let biteTimer = null, biteAt = 0;

    ws.on('message', async raw => {
        const now = Date.now();
        if (now - windowStart > 1000) {
            windowStart = now;
            messageCount = 0;
        }
        if (++messageCount > MAX_MESSAGES_PER_SECOND) return;

        let data;
        try { data = JSON.parse(raw); } catch { return; }
        const user = await userReady;

        if (data.type === 'join') {
            if (players[id] || joining) return;
            joining = true;
            if (user) {
                bananas = user.bananas;
                catches = user.catches || {};
                gear = gearFrom(user);
                user0 = user;
                // Claude: Players from before levels get XP for the fish already in their Critterpedia, once.
                if (user.xp == null) {
                    xp = xpFromCatches(catches);
                    try {
                        await usersDb.updateOne({ _id: user._id, xp: null }, { $set: { xp } });
                    } catch (err) {
                        console.error('Counting XP failed:', err);
                    }
                } else {
                    xp = Math.max(0, Number(user.xp) || 0);
                }

                claimed = stagesFrom(user);
                // Claude: Saves stages earned from the old one-stage awards, so collecting the next stage is checked against them.
                if (!user.awardStages && Array.isArray(user.awards) && user.awards.length) {
                    usersDb.updateOne({ _id: user._id, awardStages: null }, { $set: { awardStages: { ...claimed } } })
                        .catch(err => console.error('Saving award stages failed:', err));
                }
                openedPedia = user.openedPedia === true;
                counts = countsFrom(user);
                savedWeek = user.weekly && user.weekly.week === weekKey() ? weekKey() : null;
                daily = dailyFrom(user, questDay(), myTier());
                savedDay = user.daily && user.daily.day === daily.day ? daily.day : null;
                records = user.records || {};
                treeDay = user.treeDay || null;
                contracts = loadContracts(user);
                // Claude: Saves new contract offers the first time (or if any were missing), so they don't change on every visit.
                if (JSON.stringify(user.contracts) !== JSON.stringify(contracts)) {
                    try {
                        await usersDb.updateOne({ _id: user._id }, { $set: { contracts } });
                    } catch (err) {
                        console.error('Saving contracts failed:', err);
                    }
                }
                // Claude: Players from before the leaderboard get their totals counted from their Critterpedia, once.
                if (user.fishCaught == null) {
                    try {
                        await usersDb.updateOne({ _id: user._id, fishCaught: null }, { $set: { fishCaught: sumOf(catches) } });
                    } catch (err) {
                        console.error('Counting leaderboard totals failed:', err);
                    }
                }
                // Claude: Same account already playing somewhere else: disconnect that one.
                const old = onlineUsers.get(user._id);
                if (old && old.ws !== ws) kickConnection(old);
                onlineUsers.set(user._id, { ws, id });
            }
            const spot = pickSpot();
            // Claude: The name shown above this player's head: their name, or "Guest" plus their id.
            const label = user ? user.name : 'Guest ' + id;
            ws.send(JSON.stringify({
                type: 'init', id, spot, players,
                level: myLevel(),
                rod: gear.rod,
                hat: gear.hat,
                name: user ? user.name : null,
                // Claude: False for someone still on their old Discord login, so the page can offer the switch.
                google: !!(user && user.googleSub),
                label,
                bananas,
                critterpedia,
                catches,
                records,
                shop: shopCatalog,
                chumUntil: chumActive() ? chumUntil : 0, chumMythic: chumActive() && !!chumBoost
            }));
            sendGear();
            sendAwards();
            questDaySent = questDay();
            sendQuests();
            sendContracts();
            sendTree();
            // Claude: The label and rod are stored with the spot, so players who join later see everyone's names and rods.
            sendXp();
            players[id] = { spot, label, rod: gear.rod, hat: gear.hat, level: myLevel() };
            broadcast({ type: 'spawn', id, spot, label, rod: gear.rod, hat: gear.hat, level: myLevel() }, ws);
            joining = false;
            return;
        }

        if (!players[id]) return;

        if (data.type === 'cast') {
            if (now - lastCastAt < CAST_COOLDOWN_MS || !validSpot(data.x, data.y) || !inWater(data.x, data.y)) return;
            lastCastAt = now;
            casting = true;
            // Claude: Every cast (or bobber move) restarts the wait for a bite.
            clearTimeout(biteTimer);
            biteAt = 0;
            hookedFish = null;
            biteTimer = setTimeout(() => {
                biteAt = Date.now();
                // Claude: The fish is picked now, using the bobber and bait in use at the moment it bites.
                const bait = BAITS.find(b => b.id === gear.bait && gear.baits[b.id] > 0) || null;
                // Claude: A Mythic Chum running right now boosts its rarities for everyone, on top of the bait.
                const fish = pickFish(equippedBobber().luck * (bait && bait.luck ? bait.luck : 1),
                    mergeBoosts((bait && bait.boost) || {}, chumActive() && chumBoost ? chumBoost : {}));
                hookedFish = { ...fish, ...rollSize(fish.sizeRange), baitId: bait ? bait.id : null };
                // Claude: Only the zone size is sent, not the fish, so players can't tell what bit before catching it.
                if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'bite', zone: ZONE_BY_RARITY[fish.rarity] || 1 }));
            }, (() => {
                // Claude: A random wait between the shortest and longest for this player's Faster Bites level.
                const [shortest, longest] = upgradeValue('wait');
                // Claude: Chum makes every wait shorter while it's active.
                // Claude: A Mythic Chum doesn't change the waits, only the odds.
                const chum = chumActive() && !chumBoost ? CHUM.waitMultiplier : 1;
                return (shortest + Math.random() * (longest - shortest)) * 1000 * chum;
            })());
            // Claude: Only the fields the game uses are sent on, so nobody can slip in anything else.
            // Claude: The bobber picture comes from the server, so others see the bobber this player really has equipped.
            broadcast({ type: 'cast', id, x: Math.round(data.x), y: Math.round(data.y), bobber: equippedBobber().image }, ws);
            return;
        }

        if (data.type === 'reel') {
            casting = false;
            hookedFish = null;
            clearTimeout(biteTimer);
            biteAt = 0;
            broadcast({ type: 'reel', id }, ws);
            return;
        }

        if (data.type === 'catch') {
            // Claude: Only counts if a fish actually bit, and only shortly after the bite.
            if (!casting || !biteAt || now - biteAt > upgradeValue('window') * 1000 + CATCH_EXTRA_MS) return;
            biteAt = 0;
            casting = false;
            const fish = hookedFish;
            hookedFish = null;
            if (!fish) return;
            // Claude: One use of the bait that attracted this fish is spent (if there's any left).
            const bait = fish.baitId && gear.baits[fish.baitId] > 0 ? BAITS.find(b => b.id === fish.baitId) : null;
            const baitInc = bait ? { ['baits.' + bait.id]: -1 } : {};
            // Claude: Huge fish are worth more; the daily bonus adds a little to each of the first fish of the day.
            const fishBananas = fish.huge ? Math.round(fish.bananas * HUGE_BANANAS) : fish.bananas;
            // Claude: Adds this fish to any of today's quests it counts for (any fish, or that exact fish), up to the goal.
            const quests = refreshDaily();
            if (user) {
                try {
                    await saveDailyDay(user._id);
                } catch (err) {
                    console.error('Saving the quest day failed:', err);
                    return;
                }
            }
            const questIncs = {};
            let bonus = 0;
            if (daily.bonus < DAILY_BONUS.fish) {
                bonus = DAILY_BONUS.bananas;
                daily.bonus++;
                questIncs['daily.bonus'] = 1;
            }
            const earned = fishBananas + bonus;
            // Claude: XP for this fish (only logged-in players have levels).
            const xpGained = user ? XP_BY_RARITY[fish.rarity] || 1 : 0;
            const newRecord = fish.size > (Number(records[fish.id]) || 0);
            if (newRecord) records[fish.id] = fish.size;
            // Claude: Fish caught with bait count toward the bait award.
            if (bait) counts.baitFish++;
            const awardIncs = bait ? { baitFish: 1 } : {};
            quests.forEach((q, i) => {
                if (daily.claimed[i] || daily.progress[i] >= questGoalFor(q.goal, daily.tier)) return;
                if (q.fishId && q.fishId !== fish.id) return;
                daily.progress[i]++;
                questIncs['daily.progress.' + i] = 1;
            });
            // Claude: Counts toward the active contract, if this fish fits it.
            let contractCounted = false, contractKind = null;
            if (contracts.active) {
                const offer = contracts.offers[contracts.active];
                if (contracts.progress < offer.goal && contractCounts(offer, fish, contracts.kinds)) {
                    contracts.progress++;
                    questIncs['contracts.progress'] = 1;
                    contractCounted = true;
                    // Claude: For "different kinds" contracts, remembers which fish have been counted.
                    if (offer.kind === 'kinds') {
                        contracts.kinds.push(fish.id);
                        contractKind = fish.id;
                    }
                }
            }
            if (user) {
                try {
                    // Claude: A new week starts this player's weekly count from 0 before this fish is added.
                    const week = weekKey();
                    if (savedWeek !== week) {
                        await usersDb.updateOne({ _id: user._id, 'weekly.week': { $ne: week } }, { $set: { weekly: { week, fish: 0 } } });
                        savedWeek = week;
                    }
                } catch (err) {
                    console.error('Starting the weekly count failed:', err);
                    return;
                }
                try {
                    // Claude: $inc adds to the saved total, so two open tabs (or the Discord bot) can't overwrite each other's bananas.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id },
                        {
                            $inc: { bananas: earned, ['catches.' + fish.id]: 1, fishCaught: 1, 'weekly.fish': 1, xp: xpGained, ...awardIncs, ...questIncs, ...baitInc },
                            // Claude: $max only saves the size if it's bigger than their saved record.
                            $max: { ['records.' + fish.id]: fish.size },
                            ...(contractKind ? { $addToSet: { 'contracts.kinds': contractKind } } : {})
                        },
                        { returnDocument: 'after' }
                    );
                    // Claude: If their record was deleted while they were online, keep the old number instead of crashing.
                    if (updated) {
                        bananas = updated.bananas;
                        catches = updated.catches || catches;
                        if (updated.xp != null) xp = Math.max(0, Number(updated.xp) || 0);
                        gear = gearFrom(updated);
                        records = updated.records || records;
                        contracts = loadContracts(updated);
                    }
                    // Claude: Might be this week's biggest or rarest catch on the leaderboard.
                    recordWeeklyCatch({ name: user.name, fish: fish.name, fishId: fish.id, rarity: fish.rarity, image: fish.image, size: fish.size, huge: fish.huge, at: Date.now() })
                        .catch(err => console.error('Saving a weekly record failed:', err));
                } catch (err) {
                    console.error('Saving a catch failed:', err);
                    return;
                }
            } else {
                bananas += earned;
                catches[fish.id] = (catches[fish.id] || 0) + 1;
                if (bait) {
                    gear.baits[bait.id]--;
                    if (gear.baits[bait.id] <= 0) gear.bait = null;
                }
            }
            ws.send(JSON.stringify({
                type: 'caught', fishId: fish.id, count: catches[fish.id] || 1, rarity: fish.rarity, fish: fish.name, image: fish.image,
                earned, bonus, bananas, xp: xpGained,
                size: fish.size, huge: fish.huge, ratio: fish.ratio, newRecord, record: records[fish.id]
            }));
            // Claude: Tells everyone else what was caught, so it can show above this player's name.
            broadcast({ type: 'other_catch', id, rarity: fish.rarity, fish: fish.name, image: fish.image, size: fish.size, huge: fish.huge, ratio: fish.ratio }, ws);
            if (bait) sendGear();
            sendAwards();
            sendQuests();
            if (contractCounted) sendContracts();
            checkLevelUp();
            return;
        }

        if (data.type === 'buy_bobber') {
            const item = BOBBERS.find(b => b.id === data.id);
            if (!item) return;
            if (gear.bobbers.includes(item.id)) return shopError('You already have that bobber.');
            if (user) {
                try {
                    // Claude: Only goes through if they really have enough bananas and don't own it yet, checked inside the database,
                    // Claude: so double-clicking or two tabs can't buy it twice or spend bananas they don't have.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, bananas: { $gte: item.price }, bobbers: { $ne: item.id } },
                        { $inc: { bananas: -item.price }, $addToSet: { bobbers: item.id } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return shopError('Not enough bananas.');
                    }
                    bananas = updated.bananas;
                    gear = gearFrom(updated);
                } catch (err) {
                    console.error('Buying a bobber failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                if (bananas < item.price) return shopError('Not enough bananas.');
                bananas -= item.price;
                gear.bobbers.push(item.id);
            }
            sendGear();
            ws.send(JSON.stringify({ type: 'bought', kind: 'bobber', id: item.id }));
            return;
        }

        if (data.type === 'buy_bait') {
            const item = BAITS.find(b => b.id === data.id);
            if (!item) return;
            // Claude: No stocking up: only allowed while they have fewer than one pack's worth left.
            if (gear.baits[item.id] >= item.uses) return shopError('You still have ' + gear.baits[item.id] + ' ' + item.name + ' left.');
            // Claude: A newly bought bait goes into use if no other bait is in use.
            const useNow = !gear.bait;
            if (user) {
                try {
                    // Claude: Only goes through if they have enough bananas, checked inside the database.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, bananas: { $gte: item.price }, ['baits.' + item.id]: { $not: { $gte: item.uses } } },
                        // Claude: Buying a bait also clears its red ! (you know you have it now).
                        { $inc: { bananas: -item.price, ['baits.' + item.id]: item.uses, baitsBought: 1 }, $pull: { newItems: 'bait:' + item.id },
                            ...(useNow ? { $set: { bait: item.id } } : {}) },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return shopError(gear.baits[item.id] >= item.uses ? 'You still have ' + gear.baits[item.id] + ' ' + item.name + ' left.' : 'Not enough bananas.');
                    }
                    bananas = updated.bananas;
                    gear = gearFrom(updated);
                    counts = countsFrom(updated);
                } catch (err) {
                    console.error('Buying bait failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                if (bananas < item.price) return shopError('Not enough bananas.');
                bananas -= item.price;
                gear.baits[item.id] += item.uses;
                gear.newItems = gear.newItems.filter(k => k !== 'bait:' + item.id);
                counts.baitsBought++;
                if (useNow) gear.bait = item.id;
            }
            sendGear();
            sendAwards();
            ws.send(JSON.stringify({ type: 'bought', kind: 'bait', id: item.id }));
            return;
        }

        if (data.type === 'use_bait') {
            // Claude: Switches to another bait they have, or stops using bait (id null).
            const id = data.id === null ? null : BAITS.some(b => b.id === data.id) ? data.id : undefined;
            if (id === undefined || (id && !(gear.baits[id] > 0))) return;
            if (user) {
                try {
                    await usersDb.updateOne({ _id: user._id }, { $set: { bait: id } });
                } catch (err) {
                    console.error('Switching bait failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            }
            gear.bait = id;
            sendGear();
            return;
        }

        if (data.type === 'use_mythic_chum') {
            // Claude: Same rule as chum: only one chum at a time.
            if (chumActive() || chumBuying) return shopError('Chum is already active.');
            if (gear.mythicChums < 1) return shopError('You have no Mythic Chum.');
            chumBuying = true;
            try {
                if (user) {
                    // Claude: Only uses one if they have one, checked inside the database.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, mythicChums: { $gte: 1 } },
                        { $inc: { mythicChums: -1 } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return shopError('You have no Mythic Chum.');
                    }
                    gear = gearFrom(updated);
                } else {
                    gear.mythicChums -= 1;
                }
                chumUntil = Date.now() + MYTHIC_CHUM.minutes * 60000;
                chumBoost = MYTHIC_CHUM.boost;
            } catch (err) {
                console.error('Using Mythic Chum failed:', err);
                return shopError('Something went wrong. Please try again.');
            } finally {
                chumBuying = false;
            }
            sendGear();
            broadcast({ type: 'chum', until: chumUntil, by: players[id].label, mythic: true });
            return;
        }

        if (data.type === 'buy_chum') {
            // Claude: Chum can't be bought while it's still going (or while someone else's purchase is being saved).
            if (chumActive() || chumBuying) return shopError('Chum is already active.');
            chumBuying = true;
            try {
                if (user) {
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, bananas: { $gte: CHUM.price } },
                        { $inc: { bananas: -CHUM.price, chumsBought: 1 } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return shopError('Not enough bananas.');
                    }
                    bananas = updated.bananas;
                } else {
                    if (bananas < CHUM.price) return shopError('Not enough bananas.');
                    bananas -= CHUM.price;
                }
                chumUntil = Date.now() + CHUM.minutes * 60000;
                chumBoost = null;
                counts.chumsBought++;
            } catch (err) {
                console.error('Buying chum failed:', err);
                return shopError('Something went wrong. Please try again.');
            } finally {
                chumBuying = false;
            }
            sendGear();
            sendAwards();
            broadcast({ type: 'chum', until: chumUntil, by: players[id].label });
            return;
        }

        if (data.type === 'equip_bobber') {
            if (!gear.bobbers.includes(data.id)) return;
            if (user) {
                try {
                    await usersDb.updateOne({ _id: user._id }, { $set: { bobber: data.id } });
                } catch (err) {
                    console.error('Equipping a bobber failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            }
            gear.bobber = data.id;
            sendGear();
            return;
        }

        // Claude: ── Inventory ── Wear a hat they own, or take it off (id null).
        if (data.type === 'equip_hat') {
            const hatId = data.id === null ? null : gear.hats.includes(data.id) ? data.id : undefined;
            if (hatId === undefined) return;
            if (user) {
                try {
                    await usersDb.updateOne({ _id: user._id }, { $set: { hat: hatId } });
                } catch (err) {
                    console.error('Equipping a hat failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            }
            gear.hat = hatId;
            sendGear();
            showLook();
            return;
        }

        // Claude: Switch to another rod they own. Each rod keeps its own upgrade levels.
        if (data.type === 'equip_rod') {
            if (!gear.rodsOwned.includes(data.id)) return;
            if (user) {
                try {
                    await usersDb.updateOne({ _id: user._id }, { $set: { rod: data.id } });
                } catch (err) {
                    console.error('Equipping a rod failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            }
            gear.rod = data.id;
            sendGear();
            showLook();
            return;
        }

        // Claude: Buying a hat or rod, for a future clothing store or rod shop. Only items with a price can be bought.
        // Claude: Works like buy_bobber: the bananas and "already owned" are checked inside the database.
        if (data.type === 'buy_hat' || data.type === 'buy_rod') {
            const isHat = data.type === 'buy_hat';
            const item = (isHat ? HATS : RODS).find(x => x.id === data.id);
            if (!item || !(item.price > 0)) return;
            const field = isHat ? 'hats' : 'rodsOwned';
            const owned = isHat ? gear.hats : gear.rodsOwned;
            if (owned.includes(item.id)) return shopError('You already have that.');
            if (user) {
                try {
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, bananas: { $gte: item.price }, [field]: { $ne: item.id } },
                        { $inc: { bananas: -item.price }, $addToSet: { [field]: item.id } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return shopError('Not enough bananas.');
                    }
                    bananas = updated.bananas;
                    gear = gearFrom(updated);
                } catch (err) {
                    console.error('Buying a ' + (isHat ? 'hat' : 'rod') + ' failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                if (bananas < item.price) return shopError('Not enough bananas.');
                bananas -= item.price;
                owned.push(item.id);
            }
            sendGear();
            ws.send(JSON.stringify({ type: 'bought', kind: isHat ? 'hat' : 'rod', id: item.id }));
            return;
        }

        // Claude: They clicked a new item in the inventory, so its red ! goes away (on every device).
        if (data.type === 'seen_item') {
            if (!gear.newItems.includes(data.key)) return;
            if (user) {
                try {
                    await usersDb.updateOne({ _id: user._id }, { $pull: { newItems: data.key } });
                } catch (err) {
                    console.error('Clearing a new item failed:', err);
                    return;
                }
            }
            gear.newItems = gear.newItems.filter(k => k !== data.key);
            sendGear();
            return;
        }

        if (data.type === 'buy_upgrade') {
            const rod = equippedRod();
            // Claude: hasOwn stops names like "__proto__" from being treated as an upgrade.
            if (typeof data.stat !== 'string' || !Object.hasOwn(rod.upgrades, data.stat)) return;
            const upgrade = rod.upgrades[data.stat];
            const level = levelOf(data.stat);
            if (level >= upgrade.costs.length) return shopError('That upgrade is already maxed.');
            const cost = upgrade.costs[level];
            if (user) {
                const field = 'rods.' + rod.id + '.' + data.stat;
                try {
                    // Claude: Only goes through if they have enough bananas and are still at the level the price was for,
                    // Claude: so a double-click can't buy two levels for the price of one.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, bananas: { $gte: cost }, [field]: level === 0 ? { $in: [null, 0] } : level },
                        { $inc: { bananas: -cost, [field]: 1 } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return shopError('Not enough bananas.');
                    }
                    bananas = updated.bananas;
                    gear = gearFrom(updated);
                } catch (err) {
                    console.error('Buying an upgrade failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                if (bananas < cost) return shopError('Not enough bananas.');
                bananas -= cost;
                gear.rods[rod.id] = { ...gear.rods[rod.id], [data.stat]: level + 1 };
            }
            sendGear();
            sendAwards();
            return;
        }

        if (data.type === 'opened_pedia') {
            // Claude: Only recorded once. Worth very little, so it's fine that the page reports it.
            if (openedPedia) return;
            openedPedia = true;
            if (user) {
                try {
                    await usersDb.updateOne({ _id: user._id }, { $set: { openedPedia: true } });
                } catch (err) {
                    console.error('Saving opened Critterpedia failed:', err);
                }
            }
            sendAwards();
            return;
        }

        if (data.type === 'claim_quest') {
            const i = data.index;
            const quests = refreshDaily();
            if (!Number.isInteger(i) || !quests[i]) return;
            const quest = { ...quests[i], goal: questGoalFor(quests[i].goal, daily.tier), reward: questReward(rewardLevel()) };
            // Claude: Checks the quest is really finished, using the server's own count.
            if (daily.claimed[i] || daily.progress[i] < quest.goal) return;
            if (user) {
                const field = 'daily.claimed.' + i;
                try {
                    await saveDailyDay(user._id);
                    // Claude: Only pays if this quest is still unclaimed for today, checked inside the database,
                    // Claude: so clicking Collect twice (or in two tabs) can't pay twice.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, 'daily.day': daily.day, [field]: { $ne: true } },
                        { $set: { [field]: true }, $inc: { bananas: quest.reward, questsDone: 1 } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        sendQuests();
                        return;
                    }
                    bananas = updated.bananas;
                    daily.claimed[i] = true;
                    counts.questsDone++;
                } catch (err) {
                    console.error('Collecting a quest failed:', err);
                    return;
                }
            } else {
                bananas += quest.reward;
                daily.claimed[i] = true;
                counts.questsDone++;
            }
            sendGear();
            sendQuests();
            sendAwards();
            ws.send(JSON.stringify({ type: 'quest_claimed', index: i, reward: quest.reward }));
            return;
        }

        if (data.type === 'claim_award') {
            const award = AWARDS.find(a => a.id === data.id);
            if (!award) return;
            const done = claimed[award.id];
            if (done >= award.stages.length) return;
            const stage = award.stages[done];
            // Claude: Checks the goal here on the server, using the server's own numbers.
            if (stage.progress(awardStats()) < stage.goal) return;
            if (user) {
                const field = 'awardStages.' + award.id;
                try {
                    // Claude: Only pays if they're still on this stage, checked inside the database,
                    // Claude: so clicking Collect twice (or in two tabs) can't pay twice.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, [field]: done === 0 ? { $in: [null, 0] } : done },
                        { $inc: { bananas: stage.reward, [field]: 1 } },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        sendAwards();
                        return;
                    }
                    bananas = updated.bananas;
                    claimed = stagesFrom(updated);
                } catch (err) {
                    console.error('Collecting an award failed:', err);
                    return;
                }
            } else {
                bananas += stage.reward;
                claimed[award.id] = done + 1;
            }
            sendGear();
            sendAwards();
            ws.send(JSON.stringify({ type: 'award_claimed', id: award.id, reward: stage.reward }));
            return;
        }

        if (data.type === 'open_tree') {
            const day = questDay();
            if (!treeOut(day) || treeDay === day) return sendTree();
            const gift = treeGiftFor(day);
            const bananasGift = gift.bananas || 0, wormsGift = gift.worms || 0;
            // Claude: Golden Bait (uses) and Mythic Chums from the gift.
            const goldenGift = gift.golden || 0, mythicChumGift = gift.mythicChum || 0;
            // Claude: Free worms go into use if no other bait is in use.
            const useWorms = wormsGift > 0 && !gear.bait;
            // Claude: Free worms get a red ! in the inventory if they had none before.
            const newKeys = newBaitKeys(gear, [...(wormsGift > 0 ? ['worms'] : []), ...(goldenGift > 0 ? ['golden'] : [])]);
            // Claude: A hat in the gift (only if it's a real hat they don't own yet). Free, so it's marked new.
            const hatGift = HATS.some(h => h.id === gift.hat) && !gear.hats.includes(gift.hat) ? gift.hat : null;
            if (hatGift) newKeys.push('hat:' + hatGift);
            if (user) {
                try {
                    // Claude: Only pays if today's gift hasn't been opened yet, checked inside the database,
                    // Claude: so clicking twice (or in two tabs) can't open it twice.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, treeDay: { $ne: day } },
                        {
                            $set: { treeDay: day, ...(useWorms ? { bait: 'worms' } : {}) },
                            $inc: { bananas: bananasGift, ...(wormsGift ? { 'baits.worms': wormsGift } : {}), ...(goldenGift ? { 'baits.golden': goldenGift } : {}), ...(mythicChumGift ? { mythicChums: mythicChumGift } : {}) },
                            ...(newKeys.length ? { $addToSet: { newItems: { $each: newKeys }, ...(hatGift ? { hats: hatGift } : {}) } } : {})
                        },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        treeDay = day;
                        return sendTree();
                    }
                    bananas = updated.bananas;
                    gear = gearFrom(updated);
                } catch (err) {
                    console.error('Opening the tree gift failed:', err);
                    return;
                }
            } else {
                bananas += bananasGift;
                if (wormsGift) {
                    gear.baits.worms += wormsGift;
                    if (useWorms) gear.bait = 'worms';
                }
                for (const key of newKeys) if (!gear.newItems.includes(key)) gear.newItems.push(key);
                if (goldenGift) gear.baits.golden += goldenGift;
                if (mythicChumGift) gear.mythicChums += mythicChumGift;
                if (hatGift) gear.hats.push(hatGift);
            }
            treeDay = day;
            sendGear();
            sendTree();
            ws.send(JSON.stringify({ type: 'tree_opened', bananas: bananasGift, worms: wormsGift, golden: goldenGift, mythicChum: mythicChumGift,
                hat: hatGift ? HATS.find(h => h.id === hatGift).name : null }));
            return;
        }

        if (data.type === 'accept_contract') {
            const level = data.level;
            if (typeof level !== 'string' || !CONTRACT_LEVELS.includes(level)) return;
            if (contracts.active) return shopError('Finish or cancel your current contract first.');
            if (now < contracts.cooldownUntil) return shopError('You can take a new contract soon.');
            const next = { ...contracts, active: level, progress: 0, kinds: [], acceptedAt: Date.now() };
            if (user) {
                try {
                    const updated = await saveContracts(user._id, null, { $set: { contracts: next } });
                    if (!updated) {
                        await reloadUser(user._id);
                        return sendContracts();
                    }
                    contracts = loadContracts(updated);
                } catch (err) {
                    console.error('Accepting a contract failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                contracts = next;
            }
            sendContracts();
            return;
        }

        if (data.type === 'cancel_contract') {
            const level = contracts.active;
            if (!level) return;
            // Claude: The cancelled contract is replaced by a new one, and there's a short wait before taking another.
            const next = {
                ...contracts,
                offers: { ...contracts.offers, [level]: newContractOffer(level, bestLuck()) },
                active: null, progress: 0, kinds: [], acceptedAt: 0,
                cooldownUntil: Date.now() + CONTRACT_CANCEL_SECONDS * 1000
            };
            if (user) {
                try {
                    const updated = await saveContracts(user._id, level, { $set: { contracts: next } });
                    if (!updated) {
                        await reloadUser(user._id);
                        return sendContracts();
                    }
                    contracts = loadContracts(updated);
                } catch (err) {
                    console.error('Cancelling a contract failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                contracts = next;
            }
            sendContracts();
            return;
        }

        if (data.type === 'claim_contract') {
            const level = contracts.active;
            if (!level) return;
            const offer = contracts.offers[level];
            // Claude: Checks the contract is really finished, using the server's own count.
            if (contracts.progress < offer.goal) return;
            const info = contractInfo(level, offer, rewardLevel());
            const next = { ...contracts, offers: { ...contracts.offers, [level]: newContractOffer(level, bestLuck()) },
                active: null, progress: 0, kinds: [], acceptedAt: 0, cooldownUntil: 0 };
            // Claude: Speed bonus: finished within the time limit, counted by the server from when it was accepted.
            const fast = !!(info.speed && contracts.acceptedAt && now - contracts.acceptedAt <= info.speed.minutes * 60000);
            // Claude: All free bait from this contract, by bait id (normal reward plus any speed bonus).
            const freeBaits = { worms: info.worms, golden: info.goldenBait };
            if (fast) for (const [baitId, uses] of Object.entries(info.speed.bait)) freeBaits[baitId] = (freeBaits[baitId] || 0) + uses;
            // Claude: Free bait goes into use if no other bait is in use (the best one first).
            const freeBait = !gear.bait ? ['golden', 'lure', 'worms'].find(b => freeBaits[b] > 0) || null : null;
            const baitIncs = {};
            for (const [baitId, uses] of Object.entries(freeBaits)) if (uses > 0 && BAITS.some(b => b.id === baitId)) baitIncs['baits.' + baitId] = uses;
            // Claude: Free bait gets a red ! in the inventory if they had none of it before.
            const newKeys = newBaitKeys(gear, Object.keys(baitIncs).map(key => key.slice(6)));
            if (user) {
                try {
                    // Claude: Only pays if this contract is still active and finished in the database, so Collect can't pay twice.
                    const updated = await usersDb.findOneAndUpdate(
                        { _id: user._id, 'contracts.active': level, 'contracts.progress': { $gte: offer.goal } },
                        {
                            $set: { contracts: next, ...(freeBait ? { bait: freeBait } : {}) },
                            $inc: { bananas: info.reward, ...baitIncs },
                            ...(newKeys.length ? { $addToSet: { newItems: { $each: newKeys } } } : {})
                        },
                        { returnDocument: 'after' }
                    );
                    if (!updated) {
                        await reloadUser(user._id);
                        sendGear();
                        return sendContracts();
                    }
                    bananas = updated.bananas;
                    gear = gearFrom(updated);
                    contracts = loadContracts(updated);
                } catch (err) {
                    console.error('Collecting a contract failed:', err);
                    return shopError('Something went wrong. Please try again.');
                }
            } else {
                bananas += info.reward;
                for (const [key, uses] of Object.entries(baitIncs)) gear.baits[key.slice(6)] += uses;
                if (freeBait) gear.bait = freeBait;
                for (const key of newKeys) if (!gear.newItems.includes(key)) gear.newItems.push(key);
                contracts = next;
            }
            sendGear();
            sendContracts();
            ws.send(JSON.stringify({ type: 'contract_claimed', reward: info.reward, worms: info.worms, goldenBait: info.goldenBait, fast }));
            if (fast) {
                const baitNames = Object.entries(info.speed.bait).map(([baitId, uses]) => {
                    const b = BAITS.find(x => x.id === baitId);
                    const packs = b && uses / b.uses;
                    return b ? (Number.isInteger(packs) ? packs + ' ' : '') + b.name + ' (' + uses + ' fish)' : null;
                }).filter(Boolean);
                if (baitNames.length) chatToMe('Speed bonus! +' + baitNames.join(', ') + '!');
            }
            return;
        }

        if (data.type === 'get_leaderboard') {
            // Claude: At most once every 5 seconds per player.
            if (now - lastLeaderboardAt < 5000) return;
            lastLeaderboardAt = now;
            try {
                ws.send(JSON.stringify({ type: 'leaderboard', ...(await getLeaderboard()) }));
            } catch (err) {
                console.error('Loading the leaderboard failed:', err);
            }
            return;
        }

        if (data.type === 'chat') {
            if (!user) return chatToMe('Log in to chat.');
            if (now - lastChatAt < CHAT_COOLDOWN_MS) return chatToMe("You're sending messages too fast.");
            const text = cleanChat(data.text);
            if (!text) return;
            lastChatAt = now;
            try {
                // Claude: Checked on every message, so muting someone in MongoDB works even while they're online.
                const fresh = await usersDb.findOne({ _id: user._id }, { projection: { chatMuted: 1 } });
                if (fresh && fresh.chatMuted === true) return chatToMe("You can't chat right now.");
            } catch (err) {
                console.error('Checking chat mute failed:', err);
                return;
            }
            if (!players[id]) return;
            addChat({ id, name: user.name, level: players[id].level, text, at: Date.now() });
            return;
        }

        // Claude: Any other message type is ignored, so nobody can send fake messages to other players.
    });

    ws.on('close', async () => {
        clearTimeout(biteTimer);
        clearInterval(questTimer);
        // Claude: A kicked connection was already removed from the beach, so it isn't announced twice.
        if (players[id]) {
            delete players[id];
            broadcast({ type: 'leave', id });
        }
        // Claude: Forgets this account's connection, unless a newer connection has already replaced it.
        const user = await userReady;
        if (user && onlineUsers.get(user._id)?.ws === ws) onlineUsers.delete(user._id);
    });
});

function broadcast(data, except) {
    const text = JSON.stringify(data);
    for (const client of wss.clients) {
        if (client !== except && client.readyState === 1) client.send(text);
    }
}

// Claude: Makes MongoDB delete records automatically once they are `seconds` old.
// Claude: If the rule already exists with a different time (like the old 30 days), MongoDB refuses to change it,
// Claude: so the old rule is removed and the new one is created.
async function ensureExpiryRule(collection, seconds) {
    try {
        await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: seconds });
    } catch (err) {
        await collection.dropIndex('createdAt_1');
        await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: seconds });
    }
}

// Claude: Safety net: an unexpected error in one player's message is logged instead of crashing the server for everyone.
process.on('unhandledRejection', err => console.error('Unhandled error:', err));

const PORT = process.env.PORT || 3000;
// Claude: Connects to MongoDB before starting. The expiry rules delete old sessions after SESSION_SECONDS
// Claude: and unused link codes after LINK_CODE_SECONDS, automatically.
mongo.connect().then(async () => {
    await ensureExpiryRule(sessionsDb, SESSION_SECONDS);
    await ensureExpiryRule(linkCodesDb, LINK_CODE_SECONDS);
    // Claude: One Google account can only belong to one player.
    await usersDb.createIndex({ googleSub: 1 }, { unique: true, sparse: true });
    // Claude: Old weekly records are deleted after a year.
    await ensureExpiryRule(weeklyDb, 60 * 60 * 24 * 366);
    server.listen(PORT, () => console.log('Listening on port ' + PORT));
});
