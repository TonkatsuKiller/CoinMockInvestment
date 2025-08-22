// server.js
// -------------------- Imports --------------------
import express from 'express';
import session from 'express-session';
import path from 'path';
import { fileURLToPath } from 'url';
import request from 'request';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import multer from 'multer';
import mongoose from 'mongoose';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';

import { User } from './user.js';
import { judgeMarketBy10mProb } from './prediction.js';

// -------------------- Constants --------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = 3000;
const TOP_N = 10;

// -------------------- App & IO --------------------
const app = express();
const httpServer = http.createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: { origin: true, credentials: true }
});

// -------------------- Middlewares --------------------
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filepath) => {
    if (filepath.endsWith('.wav')) {
      res.setHeader('Content-Type', 'audio/wav');
    }
  }
}));
app.use(cookieParser());
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(cors({ origin: true, credentials: true }));

app.use(
  session({
    name: 'inf',
    secret: 'cointrader', // TODO: 환경변수로
    resave: false,
    saveUninitialized: false,
    cookie: { sameSite: 'lax' }
  })
);

// -------------------- Multer (Image Upload) --------------------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (!/^image\/(png|jpe?g|webp)$/i.test(file.mimetype)) {
      return cb(new Error('이미지 파일만 업로드 가능'));
    }
    cb(null, true);
  }
});

// -------------------- Helpers --------------------
const ok = (res, payload = {}) => res.json({ ok: true, ...payload });
const fail = (res, msg = 'error', code = 200) => res.status(code).json({ ok: false, msg });

const n = (x, d = 0) => {
  const v = Number(x);
  return Number.isFinite(v) ? v : d;
};

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function getAll(marketsCsv) {
  return await getJSON('https://api.upbit.com/v1/ticker?markets=' + marketsCsv);
}

async function getPrice(market) {
  const arr = await getJSON('https://api.upbit.com/v1/ticker?markets=' + market);
  return n(arr?.[0]?.trade_price, 0);
}

async function fetchTopKRW() {
  const markets = await getJSON('https://api.upbit.com/v1/market/all?isDetails=true');
  const mapName = {};
  const ids = markets
    .filter(m => typeof m.market === 'string' && m.market.toUpperCase().startsWith('KRW-'))
    .map(m => {
      mapName[m.market] = m.korean_name || '';
      return m.market;
    });

  const tickers = [];
  for (let i = 0; i < ids.length; i += 100) {
    const qs = ids.slice(i, i + 100).join(',');
    const t = await getJSON(`https://api.upbit.com/v1/ticker?markets=${qs}`);
    tickers.push(...t);
  }

  return tickers
    .map(t => ({
      market: t.market,
      korean_name: mapName[t.market] || '',
      trade_price: n(t.trade_price),
      acc_price_24h: n(t.acc_trade_price_24h),
      acc_volume_24h: n(t.acc_trade_volume_24h),
      signed_change_rate: n(t.signed_change_rate)
    }))
    .sort((a, b) => b.acc_price_24h - a.acc_price_24h)
    .slice(0, TOP_N);
}

function requireLogin(req, res, next) {
  if (!req.session?.userid) return fail(res, '로그인이 되어있지 않습니다.', 200);
  next();
}

// -------------------- Upbit Realtime Bridge --------------------
// WebSocket 브릿지는 클라에서 직접 구독해도 되지만, 여기서는 기존 구조 유지(서버가 브릿지 역할)
let ws;
function subscribeUpbit() {
  ws = new WebSocket('wss://api.upbit.com/websocket/v1');
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    request.get({ uri: 'https://api.upbit.com/v1/market/all' }, (err, res, body) => {
      if (err) return;
      try {
        const codes = JSON.parse(body).map(item => item.market);
        const msg = JSON.stringify([{ ticket: 'ticker' }, { type: 'ticker', codes, is_only_realtime: true }]);
        ws.send(msg);
      } catch {}
    });
  };

  ws.onmessage = e => {
    try {
      const text = new TextDecoder('utf-8').decode(e.data);
      const data = JSON.parse(text);
      io.emit('realtime', data);
    } catch {}
  };

  ws.onclose = () => {
    setTimeout(subscribeUpbit, 1000); // 재연결
  };

  ws.onerror = () => {
    try { ws.close(); } catch {}
  };
}
subscribeUpbit();

io.on('connection', (socket) => {
  console.log('socket connected:', socket.id);
});

// -------------------- Routes: Images --------------------
app.post('/api/image/upload', requireLogin, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return fail(res, 'no file', 400);

    const b64 = req.file.buffer.toString('base64');
    const mime = req.file.mimetype;
    const dataUrl = `data:${mime};base64,${b64}`;

    await User.updateOne(
      { _id: req.session.userid },
      { $set: { img: dataUrl } }
    );

    return ok(res, { img: dataUrl });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

// -------------------- Routes: Trade --------------------
app.post('/api/sell', requireLogin, async (req, res) => {
  try {
    const coin = String(req.body.coin || '');
    const count = n(req.body.count, 0);

    if (!coin || count <= 0) return fail(res, '잘못된 요청');

    const user = await User.findOne({ _id: req.session.userid });
    if (!user) return fail(res, '유저 없음');

    let target = user.orderlist.find(it => it.coin === coin);
    if (!target) return fail(res, '가지고 있지 않은 종목입니다.');

    if (n(target.count, 0) < count) return fail(res, '개수가 부족합니다.');

    const tradePrice = await getPrice(coin);
    const totalAsset = tradePrice * count;

    // 세션 갱신
    req.session.money = n(req.session.money) + totalAsset;

    const remain = n(target.count) - count;

    if (remain > 0) {
      // 부분 매도: 수량/원가 일부만 줄인다.
      const newTotalAsset = n(target.price) * remain; // 남은 원가(평단 * 남은 수량)
      await User.updateOne(
        { _id: req.session.userid },
        {
          $set: {
            money: req.session.money,
            'orderlist.$[e].count': remain,
            'orderlist.$[e].total_asset': newTotalAsset
          },
          $push: {
            orderhistory: { coin, price: tradePrice, count, total_asset: totalAsset }
          }
        },
        { arrayFilters: [{ 'e.coin': coin }] }
      );
    } else {
      // 전량 매도: 항목 제거
      await User.updateOne(
        { _id: req.session.userid },
        {
          $set: { money: req.session.money },
          $pull: { orderlist: { coin } },
          $push: {
            orderhistory: { coin, price: tradePrice, count, total_asset: totalAsset }
          }
        }
      );
    }

    return ok(res);
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/buy', requireLogin, async (req, res) => {
  try {
    const coin = String(req.body.coin || '');
    const k = String(req.body.k || '');
    const count = n(req.body.count, 0);
    if (!coin || count <= 0) return fail(res, '잘못된 요청');

    const tradePrice = await getPrice(coin);
    const totalAsset = tradePrice * count;

    if (totalAsset > n(req.session.money)) return fail(res, '돈이 부족합니다.');

    req.session.money = n(req.session.money) - totalAsset;

    const user = await User.findOne({ _id: req.session.userid });
    if (!user) return fail(res, '유저 없음');

    const idx = user.orderlist.findIndex(e => e.coin === coin);

    if (idx < 0) {
      // 신규 매수
      await User.updateOne(
        { _id: req.session.userid },
        {
          $set: { money: req.session.money },
          $push: { orderlist: { coin, k, price: tradePrice, count, total_asset: totalAsset } }
        }
      );
    } else {
      // 추가 매수: 수량/원가/평단 갱신
      const target = user.orderlist[idx];
      const newCount = n(target.count) + count;
      const newTotal = n(target.total_asset) + totalAsset;
      const avgPrice = newTotal / newCount;

      await User.updateOne(
        { _id: req.session.userid },
        {
          $set: {
            money: req.session.money,
            'orderlist.$[e].price': avgPrice,
            'orderlist.$[e].count': newCount,
            'orderlist.$[e].total_asset': newTotal
          }
        },
        { arrayFilters: [{ 'e.coin': coin }] }
      );
    }

    return ok(res);
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

// -------------------- Routes: User Data --------------------
app.post('/api/user/money', (req, res) => {
  return res.json({ money: n(req.session?.money, 0) });
});

app.post('/api/user/orders', requireLogin, async (req, res) => {
  try {
    const coin = String(req.body.coin || '');
    const user = await User.findOne({ _id: req.session.userid });
    if (!user) return fail(res, '유저 없음');

    const list = coin ? user.orderlist.filter(e => e.coin === coin) : user.orderlist;
    return res.json({ orderlist: list || [] });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/logout', (req, res) => {
  if (!req.session?.userid) return ok(res, { loggedOut: true });
  req.session.destroy(err => {
    if (err) console.error(err);
    res.clearCookie('inf');
    res.clearCookie('connect.sid');
    return ok(res);
  });
});

// -------------------- Routes: Auth --------------------
app.post('/api/register', async (req, res, next) => {
  try {
    if (req.session?.userid) return fail(res, '이미 로그인 되어있습니다.');

    const { id, pw, nm } = req.body || {};
    if (!id || !pw || !nm) return fail(res, '필수값 누락');

    let user = await User.findOne({ userid: id });
    if (user) return fail(res, '이미 존재하는 계정입니다.');

    let findUser = await User.findOne({ username: nm });
    if (findUser) return fail(res, '이미 존재하는 유저명입니다.');

    user = await User.create({
      userid: id,
      username: nm,
      img: 'https://www.shutterstock.com/image-vector/unrecognizable-person-icon-logo-design-260nw-2229946653.jpg',
      password: pw, // TODO: 반드시 해싱(Bcrypt)으로 변경
      money: 100_000_000,
      orderlist: [],
      orderhistory: []
    });

    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.userid = user._id.toString();
      req.session.money = n(user.money);
      req.session.save(err2 => {
        if (err2) return next(err2);
        return ok(res);
      });
    });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/login', async (req, res, next) => {
  try {
    if (req.session?.userid) return fail(res, '이미 로그인 되어있습니다.');
    const { id, pw } = req.body || {};
    if (!id || !pw) return fail(res, '필수값 누락');

    const user = await User.findOne({ userid: id });
    if (!user) return fail(res, '계정을 찾을 수 없습니다.');
    if (pw !== user.password) return fail(res, '비밀번호가 틀렸습니다.'); // TODO: bcrypt 비교

    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.userid = user._id.toString();
      req.session.money = n(user.money);
      req.session.save(err2 => {
        if (err2) return next(err2);
        return ok(res);
      });
    });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

// -------------------- Routes: Markets --------------------
app.post('/api/markets_information', async (req, res) => {
  try {
    const data = await getAll(String(req.body.coins || ''));
    return res.json({ data });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/market_price', async (req, res) => {
  try {
    const price = await getPrice(String(req.body.market || ''));
    return res.json({ price });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/markets', async (req, res) => {
  try {
    const list = await fetchTopKRW();
    return res.json(list);
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/me', requireLogin, async (req, res) => {
  try {
    const user = await User.findOne({ _id: req.session.userid });
    return res.json({ user });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

app.post('/api/users', async (req, res) => {
  try {
    const users = await User.find({}, '-password');
    return res.json({ users });
  } catch (e) {
    console.error(e);
    return fail(res, 'server error', 500);
  }
});

// -------------------- Views --------------------
app.get('/isLogin', (req, res) => {
  if (!req.session?.userid) return res.redirect('login');
  return res.redirect('/');
});

app.get('/', (req, res) => {
  res.render('index.ejs', { session: req.session });
});

app.get('/market/:coin', async (req, res) => {
  try {
    const coin = req.params.coin;
    const market = coin.split('-').reverse().join('');
    const symbol = `UPBIT:${market}`;

    const ai = await judgeMarketBy10mProb(coin);
    const aiText = `${ai.label.includes('상승') ? '👍' : '👎'} ${ai.label} (${ai.prob}% 확률)`;

    const price = await getPrice(coin);

    res.render('coin.ejs', {
      ai: aiText,
      money: n(req.session?.money, 0),
      coin,
      k: String(req.query.k || ''),
      price,
      symbol
    });
  } catch (e) {
    console.error(e);
    return res.status(500).send('server error');
  }
});

app.get('/me', (req, res) => {
  res.render('me.ejs', { session: req.session, money: n(req.session?.money, 0) });
});

app.get('/login', (req, res) => {
  return res.render('login.ejs');
});

app.get('/ranking', (req, res) => {
  return res.render('ranking.ejs', { session: req.session });
});

app.get('/register', (req, res) => {
  return res.render('register.ejs');
});

// -------------------- Start --------------------
httpServer.listen(PORT, () => {
  console.log(`listening on ${PORT}`);
});
