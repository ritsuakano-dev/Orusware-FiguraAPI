const  session = require('express-session');
const  express = require('express');
const  https = require('http');;
const  WebSocket = require('ws');
const  axios = require('axios');
const  {validate: validateUuid, parse: parseUuid} = require('uuid');
const  querystring = require('querystring');
const  path = require('path');
const fs = require('fs');
const fsp = require('fs/promises')
const bodyParser = require('body-parser');
const crypto = require('crypto');


if (!fs.existsSync("avatars")){
    fs.mkdirSync("avatars");
}

const app = express();
// const  router  = express.Router();

app.set('trust proxy', 1)

const cors = require('cors');
app.use(cors());

const genRanHex = size => [...Array(size)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');

async function calculateFileSHA256(filePath) {
    try {
        const fileBuffer = await fsp.readFile(filePath);
        const hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
        return hash;
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error('Error calculating hash:', err);
        }
        throw err;
    }
}

function formatUuid(uuid) {
    return uuid.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function getKeyByValue(object, value) {
    return Object.keys(object).find(key => object[key] === value);
  }
  

function formatUuidApi(uuidIn) {
    return new Promise((resolve, reject) => {
        try {
            // Validate the UUID
            if (!validateUuid(uuidIn)) {
                throw new Error("Failed to parse UUID");
            }

            // Assume the input is already a valid UUID string
            const uuidWithDashes = uuidIn; // You could add formatting here if needed
            resolve(uuidWithDashes);
        } catch (error) {
            // Reject with an error message
            reject({
                status: 500,
                message: error.message
            });
        }
    });
}

const server_ids = new Map();
const tokens = new Map();

// Cache of avatar file SHA-256 hashes keyed by uuid, so we don't re-read and
// re-hash the (potentially 100MB) avatar file on every profile request.
const avatarHashes = new Map();

async function getAvatarHash(uuid, avatarFile) {
    const cached = avatarHashes.get(uuid);
    if (cached !== undefined) {
        return cached;
    }
    const hash = await calculateFileSHA256(avatarFile);
    avatarHashes.set(uuid, hash);
    return hash;
}

// Notify all of a user's connected clients that their avatar changed (type 2).
function notifyAvatarChange(uuid) {
    const connections = wsMap.get(uuid);
    if (!connections) {
        return;
    }
    const buffer = Buffer.alloc(17);
    buffer.writeUInt8(2, 0);
    Buffer.from(uuid.replace(/-/g, ''), 'hex').copy(buffer, 1);
    for (const ws of connections) {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(buffer);
        }
    }
}

app.get('/api', (req, res) => {
    console.log("player Check auth")

    res.status(200).send("");
});

app.get('/api//auth/id', (req, res) => {
    const username = req.query.username;

    const serverID = genRanHex(32);


    const key = getKeyByValue(server_ids, username)
    if (key) {
        server_ids.delete(key);
    }

    server_ids.set(serverID, username)

    console.log(`Login stage 1 with username: ${username}, Hex: ${serverID}`);

    res.status(200).send(serverID);
});

app.get('/api//auth/verify', async (req, res) => {
    try {

        const token = genRanHex(16);

        const { id } = req.query; 

        const auth_server_id = id;
        const auth_username = server_ids.get(auth_server_id);

        if (!auth_username) {
            return res.status(404).json({ error: 'Failed to authenticate' });
        }

        // Construct the request URL for Mojang's API
        const request_url = `https://sessionserver.mojang.com/session/minecraft/hasJoined`;

        // Send a GET request to Mojang's API
        const response = await axios.get("https://sessionserver.mojang.com/session/minecraft/hasJoined", {
  params: {
    username: auth_username,
    serverId: auth_server_id
  },
  timeout: 10000,
  family: 4 // force IPv4 instead of IPv6
});

        // Check if the response is successful
        if (response.status !== 200) {
            return res.status(500).json({ error: 'Failed to retrieve data from the external API' });
        }

        // Parse the response JSON
        const response_json = response.data;

        // Extract the name and UUID from the response
        const result_name = response_json.name;
        const result_uuid = response_json.id;

        // Log the name and formatted UUID
        console.log(`${result_name}: ${formatUuid(result_uuid)}`);

        // Create user info
        const userinfo = {
            uuid: formatUuid(result_uuid),
            username: result_name,
        };

        // Remove any existing token for this uuid so tokens don't accumulate.
        for (const [existingToken, info] of tokens) {
            if (info.uuid === userinfo.uuid) {
                tokens.delete(existingToken);
            }
        }
        // Store the token and user info in memory
        tokens.set(token, userinfo);

        // Return the token as the response
        res.status(200).send(token);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'An internal server error occurred' });
    }
});

app.get('/api/version', (req, res) => {
    console.log('Version requested');
    res.status(200).send(JSON.stringify({
        "release":"0.1.4",
        "prerelease":"0.1.4"
    }));
});

app.get('/api/limits', (req, res) => {
    console.log('Limits requested');
    res.status(200).send(JSON.stringify({
        "rate": {
          "pingSize": 10240,
          "pingRate": 256,
          "equip": 2,
          "download": 1000,
          "upload": 1000  
        },
        "limits": {
          "maxAvatarSize": 100000000,
          "maxAvatars": 200,
          "allowedBadges": {
            "special": [0,0,0,0,0,0],
            "pride": [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]
          }
        }
    }));
});

app.get('/api/motd', (req, res) => {
    res.status(200).send("");   
});

const tokenMap = new Map();
const wsMap = new Map();

app.get('/api/:uuid/avatar', async (req, res) => { 
    const uuid = req.params.uuid;

    console.log(`Requested avatar for ${uuid}`)

    const avatarFile = path.join(__dirname, 'avatars', `${uuid}.moon`);

    try {
        const fileContent = await fsp.readFile(avatarFile);

        res.status(200).send(fileContent);
    } catch (error) {
        if (error) {
            if (error.code === 'ENOENT') {
                res.status(404).send(`Avatar not found for UUID: ${uuid}`);
            } else {
                console.error(`Error reading avatar for UUID: ${uuid}`, error);
                res.status(500).send('Server error');
            }
        }
    }
});

app.get('/api/:uuid', async (req, res) => {
    const uuid = req.params.uuid;

    if (!validateUuid(uuid)) {
        console.log(`Request At Wrong Position: ${req.method} ${req.originalUrl}`);
        return res.status(400).json({ error: 'Invalid UUID format' });
    }

    console.log(`User info requested for UUID: ${uuid}`);

    const result = formatUuid(uuid)

    const token = req.headers['token'];
    const userInfo = tokens.get(token);


    const user_info_response = {
        uuid: result,
        rank: "normal",
        equipped: [],
        lastUsed: "2023-06-14T07:16:21.265Z",
        equippedBadges: {
            special: [0, 0, 0, 0, 0, 0],
            pride: Array(25).fill(0)
        },
        version: "0.1.0-rc.14+1.19.4-b414b91c",
        banned: false
    };

    const avatarFile = path.join(__dirname, 'avatars', `${result}.moon`);

    if (userInfo) {
        try {
            const hash = await getAvatarHash(result, avatarFile);

            user_info_response.equipped.push({
                id: 'avatar',
                owner: result,
                hash: hash
            });
        } catch {
            // No avatar file for this uuid; leave equipped empty.
        }
    }


    res.status(200).send(JSON.stringify(user_info_response));
});


app.use(bodyParser.raw({ type: 'application/octet-stream', limit: '21mb' }));

app.use(bodyParser.json({limit: '21mb'}));

app.put('/api/avatar',  async (req, res) => {
    const userData = req.body;

    const token = req.headers['token'];
    const userInfo = tokens.get(token);

    if (userInfo) {
        console.log(`${userInfo.username} (${userInfo.uuid}) tried to upload`);

        const avatarFile = path.join(__dirname, 'avatars', `${userInfo.uuid}.moon`);
        try {
            await fsp.writeFile(avatarFile, userData);

            // Refresh the cached hash from the data we already have in memory
            // instead of re-reading the file from disk.
            avatarHashes.set(
                userInfo.uuid,
                crypto.createHash('sha256').update(userData).digest('hex')
            );

            notifyAvatarChange(userInfo.uuid);

            res.status(200).send("success");
        } catch (error) {
            console.error("Error saving avatar:", error);
            res.status(500).send(JSON.stringify({ error: "Error saving avatar" }));
        }
    } else {
        res.status(401).send(JSON.stringify({ error: "Unauthorized" }));
    }
});

app.delete('/api/avatar',  async (req, res) => {
    const token = req.headers['token'];
    const userInfo = tokens.get(token);

    if (userInfo) {
        console.log(`${userInfo.username} (${userInfo.uuid}) deleting avatar `);

        const avatarFile = path.join(__dirname, 'avatars', `${userInfo.uuid}.moon`);

        try {
            await fsp.unlink(avatarFile);
            avatarHashes.delete(userInfo.uuid);

            notifyAvatarChange(userInfo.uuid);

            res.status(200).send("success")
        } catch (err) {
            res.status(404).send()
        }
    } else {
        res.status(401).send(JSON.stringify({ error: "Unauthorized" }));
    }
});

app.post('/api/equip', (req, res) => {
    const equipHeader = req.body;

    const token = req.headers['token'];
    const userInfo = tokens.get(token);

    if (!userInfo) {
        return res.status(401).send(JSON.stringify({ error: "Unauthorized" }));
    }

    notifyAvatarChange(userInfo.uuid);

    console.log("Equip Header:", equipHeader);
    res.status(200).send("success");
});

const server = https.createServer(app);
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws, request) => {
    console.log('New WebSocket connection');

    // Initialize connection state
    ws.isAlive = true;
    ws.pingTimeout = null;

    // Set up ping mechanism with proper timeout handling
    ws.interval = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) {
            clearInterval(ws.interval);
            if (ws.pingTimeout) {
                clearTimeout(ws.pingTimeout);
                ws.pingTimeout = null;
            }
            return;
        }

        // If the previous ping wasn't responded to, terminate connection
        if (!ws.isAlive) {
            console.log('WebSocket ping timeout, terminating connection');
            ws.terminate();
            return;
        }

        // Mark as not alive until we get a pong
        ws.isAlive = false;
        
        try {
            ws.ping();
            
            // Set timeout for pong response
            ws.pingTimeout = setTimeout(() => {
                console.log('Pong timeout, terminating connection');
                ws.terminate();
            }, 5000); // 5 second timeout for pong response
            
        } catch (err) {
            console.error('Error sending ping:', err);
            cleanupConnection(ws);
        }
    }, 30000); // Ping every 30 seconds instead of 2 seconds

    // Handle pong responses
    ws.on('pong', () => {
        ws.isAlive = true;
        if (ws.pingTimeout) {
            clearTimeout(ws.pingTimeout);
            ws.pingTimeout = null;
        }
    });

    // Handle manual ping from client
    ws.on('ping', () => {
        if (ws.readyState === WebSocket.OPEN) {
            ws.pong();
        }
    });

    ws.on('message', (data) => {
        try {
            if (Buffer.isBuffer(data)) {
                const buffer = data;

                if (data[0] === 0) {
                    const token = buffer.slice(1).toString('utf-8');
                    tokenMap.set(ws, token);
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(Buffer.from([0]));
                    }
                }
                else if (data[0] === 1) {
                    const messageType = buffer.readUInt8(0);
                    const id = buffer.readInt32BE(1);
                    const sync = buffer.readUInt8(5) !== 0;
                    const dataBytes = buffer.slice(6);
        
                    const userInfo = tokens.get(tokenMap.get(ws));
                    if (!userInfo) {
                        console.log('Invalid token for WebSocket message');
                        return;
                    }

                    const uuidString = userInfo.uuid;
                    const uuidBuffer = Buffer.from(uuidString.replace(/-/g, ''), 'hex');
                    const newbuffer = Buffer.alloc(1 + 16 + 4 + 1 + dataBytes.length);
                    let offset = 0;

                    newbuffer.writeUInt8(messageType, offset);
                    offset += 1;

                    uuidBuffer.copy(newbuffer, offset);
                    offset += 16;

                    newbuffer.writeInt32BE(id, offset);
                    offset += 4;

                    newbuffer.writeUInt8(sync ? 1 : 0, offset);
                    offset += 1;

                    dataBytes.copy(newbuffer, offset);

                    console.log("UUID: " + uuidString);

                    const connections = wsMap.get(uuidString);
                    if (connections) {
                        for (const tws of connections) {
                            if (tws.readyState === WebSocket.OPEN) {
                                try {
                                    if (newbuffer.readUInt8(21) === 1 || tws !== ws) {
                                        tws.send(newbuffer);
                                    }
                                } catch (sendError) {
                                    console.error('Error sending message to WebSocket:', sendError);
                                    // Remove the problematic connection
                                    connections.delete(tws);
                                }
                            } else {
                                // Remove dead connections
                                connections.delete(tws);
                            }
                        }
                    }
                }
                else if (data[0] === 2) {
                    const mostSigBits = buffer.readBigUInt64BE(1);
                    const leastSigBits = buffer.readBigUInt64BE(9);

                    const mostSigBitsHex = mostSigBits.toString(16).padStart(16, '0');
                    const leastSigBitsHex = leastSigBits.toString(16).padStart(16, '0');

                    const uuid = `${mostSigBitsHex.slice(0, 8)}-${mostSigBitsHex.slice(8, 12)}-${mostSigBitsHex.slice(12, 16)}-${leastSigBitsHex.slice(0, 4)}-${leastSigBitsHex.slice(4)}`;

                    if (!wsMap.has(uuid)) {
                        wsMap.set(uuid, new Set());
                    }

                    const uuidSet = wsMap.get(uuid);
                    uuidSet.add(ws);

                    console.log(`UUID set for ws:`, uuid);
                }
                else if (data[0] === 3) {
                    const mostSigBits = buffer.readBigUInt64BE(1);
                    const leastSigBits = buffer.readBigUInt64BE(9);

                    const mostSigBitsHex = mostSigBits.toString(16).padStart(16, '0');
                    const leastSigBitsHex = leastSigBits.toString(16).padStart(16, '0');

                    const uuid = `${mostSigBitsHex.slice(0, 8)}-${mostSigBitsHex.slice(8, 12)}-${mostSigBitsHex.slice(12, 16)}-${leastSigBitsHex.slice(0, 4)}-${leastSigBitsHex.slice(4)}`;

                    if (wsMap.has(uuid)) {
                        wsMap.get(uuid).delete(ws)
                    }
                }
            }
        } catch (messageError) {
            console.error('Error processing WebSocket message:', messageError);
        }
    });

    // Cleanup function to avoid code duplication
    function cleanupConnection(ws) {
        // Clear intervals and timeouts
        if (ws.interval) {
            clearInterval(ws.interval);
            ws.interval = null;
        }
        if (ws.pingTimeout) {
            clearTimeout(ws.pingTimeout);
            ws.pingTimeout = null;
        }

        // Clean up token and UUID mappings
        const token = tokenMap.get(ws);
        if (token) {
            const userInfo = tokens.get(token);
            if (userInfo && userInfo.uuid && wsMap.has(userInfo.uuid)) {
                const connections = wsMap.get(userInfo.uuid);
                connections.delete(ws);
                if (connections.size === 0) {
                    wsMap.delete(userInfo.uuid);
                }
            }
            tokenMap.delete(ws);
        }
    }

    ws.on('close', (code, reason) => {
        console.log(`WebSocket connection closed. Code: ${code}, Reason: ${reason}`);
        cleanupConnection(ws);
    });

    ws.on('error', (err) => {
        console.error('WebSocket error:', err);
        cleanupConnection(ws);
        
        // Close the connection gracefully
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            try {
                ws.close(1011, 'Server error');
            } catch (closeError) {
                console.error('Error closing WebSocket:', closeError);
                ws.terminate();
            }
        }
    });
});

server.listen(8140, () => {
    console.log(`Server running on http://localhost:8140`);
});
