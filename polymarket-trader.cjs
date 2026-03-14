const express = require('express');
const { ethers } = require('ethers');
const crypto = require('crypto');

const app = express();
app.use(express.json());

// Polymarket credentials
const PRIVATE_KEY = process.env.POLYMARKET_PRIVATE_KEY || '2ab9571c87fa15691ced3a8d8a6aa63284033a3b42a62d92c1cf7be1eda432fd';
const API_KEY = process.env.POLYMARKET_API_KEY || 'c0f73e39-0135-6fc9-5e93-ca4717b90af0';
const API_SECRET = process.env.POLYMARKET_API_SECRET || 'qyrYTmXSmf0GwA3l9ZXuDji-8O9EaSG0ZXKjHIo4NRM=';
const API_PASSPHRASE = process.env.POLYMARKET_API_PASSPHRASE || '9fac99a3c127d0970009691443441ecb705b5b99e139232713369d9d2d42ba29';

const wallet = new ethers.Wallet(PRIVATE_KEY);

// EIP-712 for Polymarket
const domain = {
  name: "Polymarket CTF Exchange",
  version: "1",
  chainId: 137
};

const types = {
  Order: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "taker", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "makerAmount", type: "uint256" },
    { name: "takerAmount", type: "uint256" },
    { name: "expiration", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "feeRateBps", type: "uint256" },
    { name: "side", type: "uint8" },
    { name: "signatureType", type: "uint8" }
  ]
};

// Generate CLOB auth headers
function generateAuthHeaders(method, path, body = '') {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const message = timestamp + method + path + body;
  const signature = crypto.createHmac('sha256', Buffer.from(API_SECRET, 'base64'))
    .update(message)
    .digest('base64');
  
  return {
    'POLY_API_KEY': API_KEY,
    'POLY_SIGNATURE': signature,
    'POLY_TIMESTAMP': timestamp,
    'POLY_PASSPHRASE': API_PASSPHRASE
  };
}

// Create and sign order
async function createSignedOrder(tokenId, side, price, sizeUSDC) {
  // side: "BUY" or "SELL"
  // price: 0-1 (probability)
  // sizeUSDC: amount in USDC
  
  const sideNum = side === 'BUY' ? 0 : 1;
  const sizeInCents = Math.floor(sizeUSDC * 1000000);
  
  let makerAmount, takerAmount;
  if (sideNum === 0) { // BUY
    makerAmount = sizeInCents;
    takerAmount = Math.floor(sizeInCents / price);
  } else { // SELL
    makerAmount = Math.floor(sizeInCents / price);
    takerAmount = sizeInCents;
  }
  
  const order = {
    salt: Math.floor(Math.random() * 1e18).toString(),
    maker: wallet.address,
    signer: wallet.address,
    taker: "0x0000000000000000000000000000000000000000",
    tokenId: tokenId,
    makerAmount: makerAmount.toString(),
    takerAmount: takerAmount.toString(),
    expiration: Math.floor(Date.now() / 1000 + 3600).toString(),
    nonce: "0",
    feeRateBps: "0",
    side: sideNum,
    signatureType: 0
  };
  
  const signature = await wallet.signTypedData(domain, types, order);
  return { ...order, signature };
}

// Submit order to CLOB
async function submitOrder(signedOrder) {
  const path = '/order';
  const body = JSON.stringify({
    order: signedOrder,
    owner: wallet.address,
    orderType: 'GTC' // Good til cancelled
  });
  
  const headers = generateAuthHeaders('POST', path, body);
  
  const response = await fetch('https://clob.polymarket.com/order', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: body
  });
  
  return response.json();
}

// API endpoints
app.post('/trade', async (req, res) => {
  try {
    const { tokenId, side, price, size, title, betSide } = req.body;

    if (!tokenId || !side || !price || !size) {
      return res.status(400).json({ error: 'Missing required fields: tokenId, side, price, size' });
    }

    // Risk checks - $5 max for buys, unlimited for sells (take profit)
    if (side === 'BUY' && size > 5) {
      return res.status(400).json({ error: 'Max buy size is $5' });
    }

    console.log(`Creating order: ${side} ${size} USDC at ${price} for token ${tokenId}`);

    const signedOrder = await createSignedOrder(tokenId, side, price, size);
    const result = await submitOrder(signedOrder);

    // Record position if buying
    if (side === 'BUY' && result.success !== false) {
      recordPosition(tokenId, price, title || 'Unknown', betSide || 'YES');
    }

    console.log('Order result:', result);
    res.json({ success: true, order: signedOrder, result });
  } catch (error) {
    console.error('Trade error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/balance', async (req, res) => {
  try {
    const path = '/balance';
    const headers = generateAuthHeaders('GET', path);
    
    const response = await fetch('https://clob.polymarket.com/balance', {
      headers
    });
    
    const data = await response.json();
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', wallet: wallet.address });
});

// Track positions in memory (will persist entry prices)
const positionsDb = new Map();

// Get positions with current prices
app.get('/positions', async (req, res) => {
  try {
    // Get positions from Polymarket
    const path = '/positions';
    const headers = generateAuthHeaders('GET', path);

    const response = await fetch(`https://clob.polymarket.com/positions?user=${wallet.address}`, {
      headers
    });

    const data = await response.json();
    const positions = data.positions || data || [];

    // Enrich with entry prices from our db and current prices
    const enrichedPositions = await Promise.all(positions.map(async (p) => {
      const tokenId = p.asset_id || p.tokenId;
      const stored = positionsDb.get(tokenId);

      // Get current price from orderbook
      let currentPrice = 0;
      try {
        const bookRes = await fetch(`https://clob.polymarket.com/book?token_id=${tokenId}`);
        const book = await bookRes.json();
        // Best bid for selling
        currentPrice = parseFloat(book.bids?.[0]?.price || 0);
      } catch(e) {}

      return {
        ...p,
        tokenId,
        entryPrice: stored?.entryPrice || p.avgCost || p.average_price || 0,
        currentPrice,
        title: stored?.title || p.market || 'Unknown',
        side: stored?.side || 'YES'
      };
    }));

    res.json({ positions: enrichedPositions.filter(p => parseFloat(p.size || p.amount || 0) > 0) });
  } catch (error) {
    console.error('Positions error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Store position when buying
function recordPosition(tokenId, entryPrice, title, side) {
  positionsDb.set(tokenId, { entryPrice, title, side, timestamp: Date.now() });
}

const PORT = process.env.PORT || 3456;
app.listen(PORT, () => {
  console.log(`Polymarket Trader running on port ${PORT}`);
  console.log(`Wallet: ${wallet.address}`);
});
